import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pieces-'));
process.env.HLS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pieces-hls-'));
const { store } = await import('../src/db.js');
const { Router, send } = await import('../src/http.js');
const { registerAddon } = await import('../src/addon.js');
const { probe } = await import('../src/probe.js');
const { seedPrepared } = await import('../src/prefetch.js');
const { stopRunner } = await import('../src/playout.js');
const { stopReplays } = await import('../src/replay.js');
const { findPiece, isLastPiece, parsePiece, pieceName, piecePlaylist, videoFormat } = await import('../src/pieces.js');

const hasX265 = (() => { try { return /libx265/.test(execFileSync('ffmpeg', ['-v', 'error', '-encoders'], { encoding: 'utf8' })); } catch { return false; } })();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let server, base, dir;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pieces-src-'));
  const router = new Router();
  registerAddon(router);
  server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname.startsWith('/file/')) {
      const file = path.join(dir, path.basename(pathname));
      const size = fs.statSync(file).size;
      const from = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0);
      res.writeHead(206, { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${size - 1}/${size}`, 'content-length': size - from });
      return fs.createReadStream(file, { start: from }).on('error', () => {}).pipe(res);
    }
    const m = router.match(req.method, pathname);
    try {
      if (!m) return send(res, 404, 'no');
      await m.route.handler(req, res, m.params);
    } catch (e) { send(res, e.status || 500, { error: e.message }); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  stopReplays();
  for (const c of store.listChannels()) stopRunner(c.id);
  await sleep(2200);
  server.closeAllConnections();
  server.close();
});

/** A channel that has made `formats`, one program of `each` 4-second segments for every one, `published` of them shown. */
function channel(formats, each = 5, published = Infinity) {
  const r = { segments: [], programs: new Map(), visibleCount() { return Math.min(published, this.segments.length); } };
  formats.forEach((format, p) => {
    r.programs.set(p + 1, { format });
    for (let i = 0; i < each; i++) {
      const n = r.segments.length;
      r.segments.push({ name: `p${p + 1}_${i}.ts`, duration: 4, disc: n > 0 && i === 0, seq: n, program: p + 1, index: i, contentStart: n * 4 });
    }
  });
  return r;
}
const names = (text) => text.split('\n').filter((l) => l && !l.startsWith('#'));
const LATER = Date.now() + 60000;
/** A piece's playlist once its opening second is over. */
const list = (r, name) => { piecePlaylist(r, name, (s) => s.name); return piecePlaylist(r, name, (s) => s.name, 'video', LATER); };

test('the format tells apart what a player has to be set up for', () => {
  const hevc = (pix_fmt, color_transfer) => ({ codec_name: 'hevc', pix_fmt, color_transfer });
  assert.equal(videoFormat(hevc('yuv420p10le'), true), 'hevc10');
  assert.equal(videoFormat(hevc('yuv420p10le', 'smpte2084'), true), 'hevc10hdr');
  assert.equal(videoFormat(hevc('yuv420p'), true), 'hevc');
  assert.equal(videoFormat({ codec_name: 'h264', pix_fmt: 'yuv420p' }, true), 'h264');
  assert.equal(videoFormat(hevc('yuv420p10le'), false), 'h264', 're-encoded');
});

test('a piece ends where the format changes, and programs in the same format share one', () => {
  const r = channel(['hevc', 'h264', 'h264', 'hevc']);
  const one = pieceName({ seq: 2, format: 'hevc' });
  let text = list(r, one);
  assert.deepEqual(names(text), ['p1_2.ts', 'p1_3.ts', 'p1_4.ts']);
  assert.match(text, /#EXT-X-ENDLIST/);
  const next = findPiece(r, { after: 2, format: 'hevc' });
  assert.deepEqual(next, { seq: 5, format: 'h264' });
  text = list(r, pieceName(next));
  assert.equal(names(text).length, 10);
  assert.equal(text.match(/#EXT-X-DISCONTINUITY\n/g).length, 1, 'only between its two programs');
  const last = findPiece(r, { after: 5, format: 'h264' });
  assert.equal(last.seq, 15);
  assert.doesNotMatch(list(r, pieceName(last)), /ENDLIST/, 'still being made');
  assert.equal(findPiece(r, { after: 15, format: 'hevc' }), null);
});

test('a piece is not ended by video that is still waiting in the buffer', () => {
  const r = channel(['hevc', 'h264'], 5, 5);
  const name = pieceName({ seq: 0, format: 'hevc' });
  assert.doesNotMatch(list(r, name), /ENDLIST/);
  assert.equal(findPiece(r, { after: 0, format: 'hevc' }), null);
  // The H.264 program is skipped before anyone saw it, and more H.265 takes its place.
  r.programs.set(2, { format: 'hevc' });
  r.visibleCount = () => 10;
  assert.equal(names(list(r, name)).length, 10);
});

test('a piece first lists only its opening, each time it is opened', () => {
  const r = channel(['hevc', 'h264']);
  for (const name of [pieceName({ seq: 0, format: 'hevc' }), pieceName({ seq: 0, format: 'hevc' })]) {
    const text = piecePlaylist(r, name, (s) => s.name);
    assert.deepEqual(names(text), ['p1_0.ts']);
    assert.doesNotMatch(text, /ENDLIST/);
    assert.match(text, /TARGETDURATION:2\n/, 'so that the player looks for more soon');
    assert.match(piecePlaylist(r, name, (s) => s.name, 'video', LATER), /TARGETDURATION:4\n[^]*ENDLIST/);
  }
});

test('tuning in lists enough to start on when the first segment is short; a format change lists just that one', () => {
  const r = channel(['hevc'], 8);
  for (const s of r.segments) Object.assign(s, { duration: 2, contentStart: s.seq * 2 });
  const opening = (join) => names(piecePlaylist(r, pieceName({ seq: 2, format: 'hevc', join }), (s) => s.name)).length;
  assert.deepEqual([opening(true), opening(false)], [3, 1]);
  r.segments[2].duration = 5;
  assert.equal(opening(true), 1, 'long enough by itself');
});

test('tuning in starts close to the newest video; old segments drop off the front', () => {
  const r = channel(['hevc', 'h264'], 20, 30);
  assert.deepEqual(findPiece(r), { seq: 24, format: 'h264' });
  for (const s of r.segments.slice(0, 22)) s.deleted = true;
  const text = list(r, pieceName({ seq: 20, format: 'h264' }));
  assert.match(text, /MEDIA-SEQUENCE:22\n#EXT-X-DISCONTINUITY-SEQUENCE:1\n/);
  assert.equal(piecePlaylist(r, pieceName({ seq: 3, format: 'hevc' }), (s) => s.name), null, 'all of it is gone');
  for (const bad of ['', '5-h264', '../x', '5-h264-zzzzzzzz']) assert.equal(parsePiece(bad), null);
});

test('only a stream that is over has a last piece', () => {
  const r = channel(['hevc', 'h264'], 5, 5);
  assert.equal(isLastPiece(r, { after: 5, format: 'h264' }), false);
  r.finished = true;
  assert.equal(isLastPiece(r, { after: 0, format: 'hevc' }), false, 'made, but not shown yet');
  assert.equal(isLastPiece(r, { after: 5, format: 'h264' }), true);
  // One past program: what was made beyond its end doesn't count.
  Object.assign(r, { finished: false, endIndex: () => 5 });
  assert.equal(isLastPiece(r, { after: 0, format: 'hevc' }), true);
  assert.match(list(r, pieceName({ seq: 0, format: 'hevc' })), /ENDLIST/);
});

test('live and catch-up in pieces: H.265 to its end, then H.264 from its first picture', { skip: !hasX265 && 'ffmpeg with libx265 not installed', timeout: 90000 }, async () => {
  store.saveSettings({ catchup: true });
  const c = store.createChannel({ name: 'Mixed', options: { subtitles: 'off', commercialsPerBreak: 0 } });
  const start = Math.ceil(Date.now() / 1000) * 1000 - 100e3;
  const make = async (name, codec, at, seconds) => {
    const file = path.join(dir, `${name}.mkv`);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=128x96:rate=10:duration=${seconds}`, '-f', 'lavfi', '-i', `sine=duration=${seconds}`,
      '-pix_fmt', 'yuv420p', '-c:v', codec, '-preset', 'ultrafast', '-g', '20', ...(codec === 'libx265' ? ['-x265-params', 'log-level=none'] : []), '-c:a', 'aac', file]);
    store.run('INSERT INTO epg(channel_id, start, end, type, meta_id, video_id, title, origin) VALUES (?, ?, ?, ?, ?, ?, ?, \'auto\')', c.id, at, at + seconds * 1000, 'movie', `tt-${name}`, `tt-${name}`, name);
    const item = store.get('SELECT * FROM epg WHERE channel_id = ? AND video_id = ?', c.id, `tt-${name}`);
    const url = `${base}/file/${name}.mkv`;
    seedPrepared(item, c, { cand: { url, label: name, resolution: 480, headers: null }, info: await probe(url) });
  };
  await make('A', 'libx265', start, 40);
  await make('B', 'libx264', start + 40e3, 300);
  const json = async (url) => { const r = await fetch(base + url); return { status: r.status, body: await r.json() }; };
  const text = async (url) => (await fetch(new URL(url, base))).text();
  const whole = async (piece) => { // its video, once it has ended
    const video = new URL(/^video\.m3u8$/m.exec(await text(piece.url))[0], new URL(piece.url, base));
    let list;
    for (let i = 0; i < 40 && !(list = await text(video)).includes('ENDLIST'); i++) await sleep(500);
    return list;
  };
  const codecs = async (list) => {
    const found = new Set();
    for (const name of names(list)) {
      const file = path.join(dir, 'check.ts');
      fs.writeFileSync(file, Buffer.from(await (await fetch(base + name)).arrayBuffer()));
      found.add(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim().split(/\s+/)[0]);
    }
    return [...found];
  };

  const one = await json(`/app/catchup/${c.id}/open?start=${start / 1000 + 20}`);
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.equal(one.body.format, 'hevc');
  assert.ok(Math.abs(one.body.at - start - 20e3) < 5000, 'says where in the guide it starts');
  const first = await whole(one.body);
  assert.match(first, /ENDLIST/);
  assert.deepEqual(await codecs(first), ['hevc']);
  const two = await json(one.body.next);
  assert.equal(two.body.format, 'h264');
  assert.ok(Math.abs(two.body.at - start - 40e3) < 1500, `the next program starts at its start (${two.body.at - start})`);
  const second = await text(`${two.body.url.replace('index', 'video')}`);
  assert.deepEqual(await codecs(second), ['h264']);
  assert.match(names(second)[0], /p2_0+\.ts$/, 'from its first segment');
  assert.equal((await fetch(`${base}/app/catchup/${c.id}/open?start=${start / 1000}`, { method: 'HEAD' })).status, 200);

  const live = await json(`/app/live/${c.id}/open`);
  assert.deepEqual([live.status, live.body.format], [200, 'h264']);
  assert.match(await text(live.body.url), /^video\.m3u8$/m);
  assert.deepEqual(await codecs(await text(live.body.url.replace('index', 'video'))), ['h264']);
  assert.match(await text(`/live/${c.id}/video.m3u8`), /EXTINF/, 'the usual address works alongside');
  assert.equal((await json(two.body.next)).status, 404, 'tuning in ended the catch-up stream');
  assert.equal((await json('/app/live/999/open')).status, 404);
  assert.equal((await json(`/app/live/${c.id}/open?after=x`)).status, 400);
});

test('a player always has 5 seconds of video to spare after tuning in or a format change, with segments as uneven as real ones', () => {
  // A real copied show. Players look again once the target duration is over, and a live channel publishes 30s ahead.
  const real = [6.673, 2.461, 5.881, 1.919, 2.502, 4.421, 8.383, 2.92, 1.585, 1.501, 1.877, 1.126, 1.335, 1.794, 2.168, 1.043, 1.502, 2.335, 3.254, 1.668, 1.627, 1.292, 1.711, 1.084, 2.586];
  const r = { segments: [], programs: new Map([[1, { format: 'hevc10' }], [2, { format: 'h264' }]]) };
  let content = 0;
  [1, 2].forEach((program) => [...real, ...real].forEach((duration, index) => {
    r.segments.push({ name: `p${program}_${index}.ts`, duration, program, index, seq: r.segments.length, disc: program === 2 && index === 0, contentStart: content });
    content += duration;
  }));
  /** Watches from `at` seconds into the channel; returns the least video it ever had left, and when its piece ended. */
  const watch = (at, opts) => {
    let t = at;
    r.visibleCount = () => r.segments.filter((s) => s.contentStart <= t + 30).length;
    const name = pieceName(findPiece(r, opts));
    let least = Infinity;
    let opened = false;
    for (;;) {
      const text = piecePlaylist(r, name, (s) => s.name, 'video', t * 1000);
      const loaded = [...text.matchAll(/EXTINF:([\d.]+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
      if (text.includes('ENDLIST')) return { least, ended: at + loaded };
      const wait = Number(/TARGETDURATION:(\d+)/.exec(text)[1]);
      t += wait;
      if (opened) least = Math.min(least, loaded - (t - at)); // (it doesn't start on the opening alone if that's short)
      opened = true;
      if (t + 30 > content) return { least }; // the end of what was made for this test
    }
  };
  for (let at = 0; at < 40; at += 1.7) {
    const tunedIn = watch(at, {});
    assert.ok(tunedIn.least > 5, `tuned in at ${at}s: ${tunedIn.least}s left`);
    const next = watch(tunedIn.ended + 1, { after: 0, format: 'hevc10' });
    assert.ok(next.least > 5 && next.least < Infinity, `format change after tuning in at ${at}s: ${next.least}s left`);
  }
});
