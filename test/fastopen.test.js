import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-fast-'));
process.env.HLS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-fast-hls-'));
const { fastUrl, startFastOpen, stopFastOpen } = await import('../src/fastopen.js');
const { probe } = await import('../src/probe.js');
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = 1 << 20;
let silent = ''; // the next request for video gets: no answer at all ('before'), or an answer and then nothing ('after')
let origin, base, asked = [], gone = false, body = crypto.randomBytes(24 * MB), lastHeaders;

before(async () => {
  origin = http.createServer((req, res) => { // the video service: /x sends you on to /real/x
    if (gone) return res.writeHead(404).end();
    if (!req.url.startsWith('/real')) return res.writeHead(302, { location: `/real${req.url}` }).end();
    lastHeaders = req.headers;
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0);
    asked.push(from);
    const quiet = from > MB && from < body.length - 4 * MB && silent;
    if (quiet) silent = '';
    if (quiet === 'before') return;
    res.writeHead(206, { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${body.length - 1}/${body.length}`, 'content-length': body.length - from });
    if (quiet === 'after') return res.flushHeaders();
    let at = from; // in pieces, as a network does, so that a reader can leave
    const more = () => { while (at < body.length && !res.destroyed) { const ok = res.write(body.subarray(at, at += 65536)); if (!ok) return res.once('drain', more); } res.end(); };
    more();
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${origin.address().port}`;
  assert.equal(fastUrl(`${base}/a`, null, { check: true }), `${base}/a`, 'not running: the address as it is');
  assert.ok(await startFastOpen());
});
after(() => { stopFastOpen(); origin.closeAllConnections(); origin.close(); });

/** Reads `length` bytes from `from`, then leaves, as ffmpeg does. */
const read = (url, from, length) => new Promise((resolve, reject) => {
  const req = http.get(url, { headers: { range: `bytes=${from}-` } }, (res) => {
    if (res.statusCode !== 206) { res.resume(); return resolve({ status: res.statusCode, location: res.headers.location }); }
    const got = []; let n = 0;
    res.on('data', (d) => { got.push(d); n += d.length; if (n >= length) { req.destroy(); resolve({ status: 206, range: res.headers['content-range'], data: Buffer.concat(got).subarray(0, length) }); } });
    res.on('end', () => resolve({ status: 206, range: res.headers['content-range'], data: Buffer.concat(got) }));
  });
  req.on('error', reject);
});

test('the beginning and the end of a checked file are read once; the video comes from its own address', async () => {
  const url = `${base}/one`;
  asked = [];
  const check = fastUrl(url, { 'x-key': 'k' }, { check: true });
  const size = body.length;
  assert.deepEqual((await read(check, 0, 5000)).data, body.subarray(0, 5000));
  assert.equal(lastHeaders['x-key'], 'k', 'the file is asked for with its own headers');
  assert.deepEqual((await read(check, size - 2 * MB, 5000)).data, body.subarray(size - 2 * MB, size - 2 * MB + 5000));
  await sleep(300);
  const before = asked.length;
  const play = fastUrl(url, { 'x-key': 'k' }, { offset: 600 });
  assert.equal(play, check);
  const head = await read(play, 100, 3000);
  assert.deepEqual(head.data, body.subarray(100, 3100));
  assert.equal(head.range, `bytes 100-${size - 1}/${size}`);
  assert.deepEqual((await read(play, size - MB, MB)).data, body.subarray(size - MB), 'also what the check itself had not read');
  assert.equal(asked.length, before, 'nothing was asked for again');
  const video = await read(play, 5 * MB, 10);
  assert.deepEqual([video.status, video.location], [302, url]);
});

test('a reader that wants more than was kept gets it', async () => {
  const url = `${base}/more`;
  const check = fastUrl(url, null, { check: true });
  await read(check, 0, 1000);
  await sleep(200);
  assert.deepEqual((await read(fastUrl(url, null, { offset: 600 }), 0, 3 * MB)).data, body.subarray(0, 3 * MB));
});

test('of two kept parts that overlap, the one that goes on furthest is used', async () => {
  const url = `${base}/overlap`; // ffmpeg reads a little from the start, then again from just after the header, much further
  const check = fastUrl(url, null, { check: true });
  await read(check, 0, 1000);
  await sleep(200);
  await read(check, 900, 1000); // from what was kept; then on from there, as a file that takes long to recognize
  await read(check, 500000, 4 * MB);
  await sleep(300);
  asked = [];
  const play = fastUrl(url, null, { offset: 600 });
  assert.deepEqual((await read(play, 0, 3 * MB)).data, body.subarray(0, 3 * MB));
  assert.deepEqual((await read(play, 7000, 3 * MB)).data, body.subarray(7000, 7000 + 3 * MB));
  assert.deepEqual(asked, [], 'nothing was asked for again');
});

test('checking a file really checks it, and trouble is passed on', async () => {
  const url = `${base}/gone`;
  await read(fastUrl(url, null, { check: true }), 0, 1000);
  gone = true;
  assert.equal((await read(fastUrl(url, null, { check: true }), 0, 10)).status, 404);
  gone = false;
  assert.equal((await read(`${new URL(fastUrl(url, null, { check: true })).origin}/nothing`, 0, 10)).status, 404);
  assert.equal(fastUrl(url, null, { offset: 5 }), url, 'from the beginning, the file reads on from there');
  assert.equal(fastUrl('/a/local/file.mkv', null, { offset: 600 }), '/a/local/file.mkv');
});

test('ffmpeg gets the same video as from the file itself, with one request', { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 60000 }, async () => {
  const file = path.join(process.env.DATA_DIR, 'v.mkv');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=180', '-f', 'lavfi', '-i', 'sine=duration=180', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '18', '-g', '50', '-c:a', 'aac', file]);
  body = fs.readFileSync(file);
  assert.ok(body.length > 20 * MB, `big enough to have a middle (${body.length})`);
  const url = `${base}/film`;
  assert.equal(Math.round((await probe(url)).duration), 180);
  await sleep(300);
  const frames = (input) => new Promise((ok, bad) => execFile('ffmpeg', ['-v', 'error', '-reconnect', '1', '-ss', '70', '-i', input, '-t', '3', '-map', '0:v', '-c', 'copy', '-f', 'framemd5', '-'], (e, out) => (e ? bad(e) : ok(out.split('\n').filter((l) => !l.startsWith('#')).join()))));
  const real = await frames(url);
  asked = [];
  assert.equal(await frames(fastUrl(url, null, { offset: 70 })), real);
  assert.equal(asked.length, 1, `asked for ${asked}`);
});

test('a link that stopped working fails, rather than play the file from its beginning', { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 30000 }, async () => {
  const url = `${base}/expired`; // the film of the test before
  assert.ok(await probe(url));
  await sleep(300);
  gone = true;
  const input = fastUrl(url, null, { offset: 70 });
  const out = await new Promise((ok) => execFile('ffmpeg', ['-v', 'error', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1', '-reconnect_on_http_error', '5xx', '-reconnect_delay_max', '5',
    '-ss', '70', '-i', input, '-t', '3', '-map', '0:v', '-c', 'copy', '-f', 'framemd5', '-'], { timeout: 20000 }, (e, text, err) => ok({ e, err, frames: text.split('\n').filter((l) => l && !l.startsWith('#')).length })));
  gone = false;
  assert.equal(out.frames, 0, out.err.slice(0, 300));
});

for (const when of ['before', 'after']) {
  test(`a service that goes silent ${when} it answers is asked again within seconds`, { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 30000 }, async () => {
    const { ChannelRunner } = await import('../src/playout.js');
    const url = `${base}/silent-${when}`; // the same film again
    const info = await probe(url);
    await sleep(300);
    const args = ChannelRunner.prototype.mainArgs.call({ capsBurst: true }, { url }, info, { options: {} }, 70, 3, null, { burst: 30 });
    const play = () => new Promise((ok) => execFile('ffmpeg', [...args, '-f', 'framemd5', '-'], { timeout: 25000 }, (e, text) => ok(e ? [] : text.split('\n').filter((l) => l.startsWith('0,')))));
    const usual = await play();
    assert.ok(usual.length >= 70, `${usual.length} frames`);
    asked = [];
    silent = when;
    const t0 = Date.now();
    assert.deepEqual(await play(), usual, 'the same picture as without trouble');
    assert.ok(Date.now() - t0 < 9000, `took ${Date.now() - t0}ms`);
    assert.equal(silent, '', 'it did go silent');
    assert.equal(asked.at(-1), asked[0], 'asked for the same place again');
  });
}
