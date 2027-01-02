// Opening a file part-way with fewer round trips, so tuning in is quicker.
//
// To start in the middle of a remote file, ffmpeg first reads its beginning (what's in it) and its end (where every
// second is), each twice, over a new connection every time: six requests before the one for the video. Those two bits
// never change, and checking the file in advance reads them as well. So both go through a small server of our own, on
// this machine only: it keeps what was read of a file's beginning and end and answers from that, and sends ffmpeg on
// to the real address for everything else. The video itself never passes through here.

import crypto from 'node:crypto';
import http from 'node:http';
import { log } from './config.js';

const HEAD_BYTES = 1 << 20; // a request starting within this is for the beginning...
const TAIL_BYTES = 16 << 20; // ...and one starting this close to the end is for the index there
const MAX_PART_BYTES = 16 << 20;
const FINISH_BYTES = 4 << 20; // an index no bigger than this is read to its end, also when the reader has seen enough
const MAX_TOTAL_BYTES = 128 << 20; // all files together; usually each takes well under 1 MB
const MAX_AGE_MS = 3 * 3600 * 1000;
const BEFORE_BYTES = 1 << 20; // a check reads at most what's after the index, so this much before that is fetched as well
const MORE_MS = 300; // a reader that wants more than what was kept is still there after this long
const MIN_OFFSET_SECONDS = 60; // starting nearer the beginning reads on from there, which is for the real address

const files = new Map(); // id -> { url, headers, size, parts: [{ from, data }], at }
const ids = new Map(); // what a file is known by -> id
let port = 0;

const keyOf = (url, headers) => `${url}\n${JSON.stringify(headers || {})}`;
const bytesOf = (f) => f.parts.reduce((sum, p) => sum + p.data.length, 0);

function forget(id) {
  const f = files.get(id);
  if (!f) return;
  files.delete(id);
  ids.delete(keyOf(f.url, f.headers));
}

function keep(f, from, data) {
  if (!data.length || !files.has(f.id)) return;
  const known = f.parts.find((p) => from >= p.from && from + data.length <= p.from + p.data.length);
  if (known) return;
  f.parts = f.parts.filter((p) => !(p.from >= from && p.from + p.data.length <= from + data.length));
  f.parts.push({ from, data });
  let total = 0;
  for (const x of files.values()) total += bytesOf(x);
  for (const [id, x] of files) { // oldest first
    if (total <= MAX_TOTAL_BYTES) break;
    total -= bytesOf(x);
    forget(id);
  }
}

/** What was kept of the file from `from` on: one or more parts that follow on from each other, or overlap. */
function kept(f, from) {
  const chunks = [];
  for (let at = from; ;) {
    let best = null;
    for (const p of f.parts) if (at >= p.from && at < p.from + p.data.length && !(best && best.from + best.data.length >= p.from + p.data.length)) best = p;
    if (!best) return { chunks, end: at };
    chunks.push(best.data.subarray(at - best.from));
    at = best.from + best.data.length;
  }
}

/** Passes on the file from `from`, keeping what goes by. */
async function relay(f, from, res, answered = false) {
  const stop = new AbortController();
  let finish = false;
  res.on('close', () => { if (!finish) stop.abort(); });
  const chunks = [];
  let length = 0;
  try {
    const r = await fetch(f.url, { headers: { ...f.headers, range: `bytes=${from}-` }, signal: stop.signal });
    const size = Number(/\/(\d+)$/.exec(r.headers.get('content-range') || '')?.[1]);
    if (r.status !== 206 || !size) {
      stop.abort();
      if (answered) return res.destroy();
      if (r.status >= 400) return res.writeHead(r.status).end();
      return toFile(f, res); // doesn't do ranges: ffmpeg knows what to do with that
    }
    f.size = size;
    if (f.check) widen(f, size - BEFORE_BYTES); // some files' checks never look at the end
    finish = from >= HEAD_BYTES && size - from <= FINISH_BYTES;
    if (!answered) begin(f, from, res);
    for await (const chunk of r.body) {
      if (length < MAX_PART_BYTES) { chunks.push(chunk); length += chunk.length; }
      if (!res.destroyed && !res.write(chunk) && !res.destroyed) {
        await new Promise((go) => {
          const on = () => { res.off('drain', on); res.off('close', on); go(); };
          res.on('drain', on);
          res.on('close', on);
        });
      }
      if (res.destroyed && !finish) break;
    }
    res.end();
  } catch (e) {
    if (e.name !== 'AbortError') {
      log.debug(`opening a file quickly: ${e.message}`);
      if (res.headersSent) res.destroy(); else toFile(f, res);
    }
  } finally {
    const edge = answered || from < HEAD_BYTES || from > f.size - TAIL_BYTES; // answered: it goes on from a kept part
    if (edge) keep(f, from, Buffer.concat(chunks));
    if (finish) widen(f, from);
  }
}

/** Fetches the end of the file, from a little before `from`: that's where the index usually is. */
async function widen(f, from) {
  const start = Math.max(HEAD_BYTES, from - BEFORE_BYTES);
  if (f.wide <= from || start >= f.size) return;
  f.wide = start;
  try {
    const r = await fetch(f.url, { headers: { ...f.headers, range: `bytes=${start}-` }, signal: AbortSignal.timeout(20000) });
    if (r.status === 206) keep(f, start, Buffer.from(await r.arrayBuffer()));
    else await r.body?.cancel();
  } catch { /* then it's fetched when it's needed */ }
}

const begin = (f, from, res) => res.writeHead(206, {
  'content-type': 'application/octet-stream', 'accept-ranges': 'bytes', 'content-length': f.size - from,
  'content-range': `bytes ${from}-${f.size - 1}/${f.size}`, connection: 'close',
});
const toFile = (f, res) => res.writeHead(302, { location: f.url, connection: 'close' }).end();

const server = http.createServer((req, res) => {
  const f = files.get(req.url.slice(1));
  if (!f) return res.writeHead(404).end();
  const from = Number(/^bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0);
  const { chunks, end } = kept(f, from);
  if (f.size && end > from) {
    begin(f, from, res);
    for (const chunk of chunks) res.write(chunk);
    if (end >= f.size) return res.end();
    const more = setTimeout(() => { relay(f, end, res, true); }, MORE_MS);
    return res.on('close', () => clearTimeout(more));
  }
  if (f.size && from >= HEAD_BYTES && from <= f.size - TAIL_BYTES) return toFile(f, res);
  relay(f, from, res);
});
server.on('clientError', (_e, socket) => socket.destroy());

/** Starts it. Without it, or when it can't start, files are opened at their own address, as ever. */
export const startFastOpen = () => new Promise((resolve) => {
  if (port) return resolve(true);
  server.once('error', (e) => { log.warn(`files will open a little slower: ${e.message}`); resolve(false); });
  server.listen(0, '127.0.0.1', () => { port = server.address().port; server.unref(); resolve(true); });
});
export const stopFastOpen = () => { port = 0; files.clear(); ids.clear(); server.closeAllConnections(); server.close(); };

/**
 * The address to open a file at. `check` is for finding out whether the file is there at all: what was kept of it is
 * thrown away, so the answer is a real one. Otherwise `offset` is where in it (seconds) playing starts.
 */
export function fastUrl(url, headers, { check = false, offset = 0 } = {}) {
  if (!port || !/^https?:/i.test(url) || (!check && offset < MIN_OFFSET_SECONDS)) return url;
  const key = keyOf(url, headers);
  let id = ids.get(key);
  if (id && (check || Date.now() - files.get(id).at > MAX_AGE_MS)) { forget(id); id = null; }
  if (!id) {
    id = crypto.randomBytes(16).toString('hex');
    ids.set(key, id);
    files.set(id, { id, url, headers, check, size: 0, parts: [], at: Date.now() });
  }
  return `http://127.0.0.1:${port}/${id}`;
}
