import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-replay-'));
process.env.HLS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-replay-hls-'));
const { store } = await import('../src/db.js');
const { Router, send } = await import('../src/http.js');
const { registerAddon } = await import('../src/addon.js');
const { probe } = await import('../src/probe.js');
const { seedPrepared } = await import('../src/prefetch.js');
const { mayWatch, tuneIn } = await import('../src/playout.js');
const { ReplayRunner, openReplay, parseTime, peekReplay, replayEnd, replayKey, stopIdleReplays, stopReplays } = await import('../src/replay.js');

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const ME = '127.0.0.1';
const LENGTH = 300; // seconds in each test program
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let server, base, dir;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-replay-src-'));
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
  await sleep(2200); // stopping deletes its files a moment later
  server.closeAllConnections();
  server.close();
});

const addItem = (c, name, start, end) => {
  store.run('INSERT INTO epg(channel_id, start, end, type, meta_id, video_id, title, origin) VALUES (?, ?, ?, ?, ?, ?, ?, \'auto\')', c.id, start, end, 'movie', `tt-${name}`, `tt-${name}`, name);
  return store.get('SELECT * FROM epg WHERE channel_id = ? AND video_id = ?', c.id, `tt-${name}`);
};

/** A program whose picture tells where in it you are: brightness goes up by 1 every 2 seconds. */
async function program(c, name, start, end) {
  const file = path.join(dir, `${name}.mkv`);
  if (!fs.existsSync(file)) {
    const srt = path.join(dir, `${name}.srt`);
    const t = (s) => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')},000`;
    fs.writeFileSync(srt, Array.from({ length: LENGTH - 1 }, (_, i) => `${i + 1}\n${t(i)} --> ${t(i + 1)}\n${name} ${i}\n`).join('\n'));
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=size=64x64:rate=5:duration=${LENGTH},format=yuv420p,geq=lum='20+floor(T/2)':cb=128:cr=128`,
      '-f', 'lavfi', '-i', `sine=duration=${LENGTH}`, '-i', srt, '-map', '0', '-map', '1', '-map', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '4', '-g', '10',
      '-c:a', 'aac', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng', file]);
  }
  const url = `${base}/file/${name}.mkv`;
  const info = await probe(url);
  const item = addItem(c, name, start, end);
  seedPrepared(item, c, { cand: { url, label: name, resolution: 480, headers: null }, info });
  return item;
}

const get = async (url) => { const r = await fetch(new URL(url, base)); return { status: r.status, text: await r.text() }; };
const open = async (c, at, end = '') => {
  const r = await get(`/catchup/${c.id}/index.m3u8?start=${Math.floor(at / 1000)}&end=${end && Math.floor(end / 1000)}`);
  assert.equal(r.status, 200, r.text);
  return { video: /^\/replay\S+video\.m3u8$/m.exec(r.text)[0], subs: /URI="([^"]+)"/.exec(r.text)?.[1] };
};
const segments = (text) => text.split('\n').filter((l) => l && !l.startsWith('#'));
/** Seconds into its program that a segment starts at, read off the picture. */
const secondsAt = async (playlist, name) => {
  const ts = path.join(dir, `${Math.random()}.ts`);
  fs.writeFileSync(ts, Buffer.from(await (await fetch(new URL(name, new URL(playlist, base)))).arrayBuffer()));
  const px = execFileSync('ffmpeg', ['-v', 'error', '-i', ts, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-']);
  return (px[0] - 20) * 2;
};
const near = (a, b, by = 5) => assert.ok(Math.abs(a - b) <= by, `${a} is not within ${by} of ${b}`);

test('times are read in seconds or milliseconds, and a link that was not filled in is refused', () => {
  assert.equal(parseTime('1798700000'), 1798700000000);
  assert.equal(parseTime('1798700000123'), 1798700000123);
  for (const bad of ['{utc}', '', null, '-5', '0']) assert.equal(parseTime(bad), null);
});

test('only a single program that is over ends the stream', () => {
  const c = store.createChannel({ name: 'Ends' });
  const now = Date.now();
  addItem(c, 'past', now - 7200e3, now - 3600e3);
  addItem(c, 'on', now - 3600e3, now + 600e3);
  assert.equal(replayEnd(c.id, now - 7200e3, now - 3600e3, now), now - 3600e3);
  assert.equal(replayEnd(c.id, now - 7100e3, now - 3000e3, now), null, 'a rewind asks for some hours, not a program');
  assert.equal(replayEnd(c.id, now - 3600e3, now, now), null, 'still on: players that give "now" as its end');
  assert.equal(replayEnd(c.id, now - 3600e3, now + 600e3, now), null);
  assert.equal(replayEnd(c.id, now - 3600e3, null, now), null);
});

test('the playlist offers catch-up only when it is turned on, and the guide then goes back a day', async () => {
  const c = store.createChannel({ name: 'Listed' });
  const now = Date.now();
  addItem(c, 'early', now - 21 * 3600e3, now - 20 * 3600e3);
  assert.ok(!(await get('/playlist.m3u')).text.includes('catchup'));
  assert.ok(!(await get('/epg.xml')).text.includes('<title>early</title>'));
  assert.equal((await get(`/catchup/${c.id}/index.m3u8?start=${Math.floor(now / 1000) - 60}`)).status, 404);
  store.saveSettings({ catchup: true });
  const line = (await get('/playlist.m3u')).text.split('\n').find((l) => l.endsWith(',Listed'));
  assert.ok(line.includes(`catchup="default" catchup-days="1" catchup-source="${base}/catchup/${c.id}/index.m3u8?start={utc}&end={utcend}"`), line);
  assert.ok((await get('/epg.xml')).text.includes('<title>early</title>'));
  assert.equal((await get(`/catchup/${c.id}/index.m3u8?start={utc}`)).status, 400);
  assert.equal((await get(`/catchup/${c.id}/index.m3u8?start=${Math.floor(now / 1000) - 60 * 3600}`)).status, 404, 'before the guide');
});

test('rewinding lands on the right second, carries on into the next program, and leaves the guide alone', { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 120000 }, async () => {
  store.saveSettings({ catchup: true });
  const c = store.createChannel({ name: 'Rewind', options: { subtitles: 'soft' } });
  const now = Date.now();
  // A, a minute of commercials, then B, which is on now.
  const aStart = now - 560e3;
  const bStart = aStart + (LENGTH + 60) * 1000;
  await program(c, 'A', aStart, aStart + LENGTH * 1000);
  await program(c, 'B', bStart, bStart + LENGTH * 1000);
  const guide = JSON.stringify(store.epgRange(c.id, 0, now * 2));
  tuneIn(ME, c.id);

  // 100 seconds into A, as a player asks when rewinding: four hours from there.
  const one = await open(c, aStart + 100e3, aStart + 100e3 + 4 * 3600e3);
  assert.ok(!mayWatch(ME, c.id), 'the live channel was released');
  await sleep(1500);
  let list = (await get(one.video)).text;
  assert.ok(list.includes('#EXT-X-START:TIME-OFFSET=0') && !list.includes('ENDLIST'));
  const shown = [...list.matchAll(/EXTINF:([\d.]+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
  assert.ok(shown >= 6 && shown <= 18, `opens close to where it starts (${shown}s)`);
  near(await secondsAt(one.video, segments(list)[0]), 100);
  const cues = (await get(new URL(segments((await get(one.subs)).text)[0], new URL(one.subs, base)))).text;
  near(Number(/^A (\d+)$/m.exec(cues)?.[1]), 100);

  // Further on, in what's been made already: the same stream with a new playlist, at once.
  await sleep(1500);
  const t0 = Date.now();
  const two = await open(c, aStart + 200e3, aStart + 200e3 + 4 * 3600e3);
  assert.ok(Date.now() - t0 < 500, 'no new stream to wait for');
  assert.equal(two.video.split('-')[0], one.video.split('-')[0]);
  assert.notEqual(two.video, one.video);
  assert.equal((await get(one.video)).status, 404, 'the old playlist is over');
  near(await secondsAt(two.video, segments((await get(two.video)).text)[0]), 200, 7);
  // The same link again is the same player, opening it twice.
  assert.equal((await open(c, aStart + 200e3, aStart + 200e3 + 4 * 3600e3)).video, two.video);

  // Over the end of A: B follows straight after, from its beginning.
  const three = await open(c, aStart + 290e3);
  for (let i = 0; i < 20 && !(list = (await get(three.video)).text).includes('DISCONTINUITY\n'); i++) await sleep(1000);
  const first = list.slice(list.indexOf('#EXT-X-DISCONTINUITY\n')).split('\n').find((l) => l && !l.startsWith('#'));
  near(await secondsAt(three.video, first), 0, 3);

  // Back again, to before where the stream started: that takes a new one.
  const four = await open(c, aStart + 20e3);
  assert.notEqual(four.video.split('-')[0], one.video.split('-')[0]);
  assert.equal(peekReplay(one.video.split('/')[2], { anyView: true }), null, 'the old one was stopped');
  near(await secondsAt(four.video, segments((await get(four.video)).text)[0]), 20);

  // Two quick presses: the first gives way to the second.
  const press = (s) => get(`/catchup/${c.id}/index.m3u8?start=${Math.floor(aStart / 1000) + s}`);
  const [replaced, second] = await Promise.all([press(10), sleep(50).then(() => press(5))]);
  assert.deepEqual([replaced.status, second.status], [409, 200]);

  assert.equal(JSON.stringify(store.epgRange(c.id, 0, now * 2)), guide, 'the guide was not touched');
  assert.equal(store.get('SELECT * FROM playout_state WHERE channel_id = ?', c.id), undefined);
});

test('a single past program ends where it ended', { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 60000 }, async () => {
  store.saveSettings({ catchup: true });
  const c = store.createChannel({ name: 'Once' });
  const start = Math.floor(Date.now() / 1000) * 1000 - 600e3 + 700; // players only send whole seconds
  const end = start + LENGTH * 1000;
  await program(c, 'A', start, end);
  await program(c, 'B', end, end + LENGTH * 1000);
  const whole = await open(c, start, end);
  await sleep(3000);
  const r = peekReplay(whole.video.split('/')[2]);
  assert.deepEqual([r.view.at, r.replay.until, r.program], [start, end, 1], 'just that program');
  const last = await open(c, end - 15e3, end); // near its end; it's the same stream, asked for from there
  let list;
  for (let i = 0; i < 20 && !(list = (await get(last.video)).text).includes('#EXT-X-ENDLIST'); i++) await sleep(1000);
  assert.ok(list.includes('#EXT-X-ENDLIST'), list);
  assert.ok(!list.includes('DISCONTINUITY\n'), 'nothing of the next program');
  near(await secondsAt(last.video, segments(list)[0]), LENGTH - 15, 7);
});

test('four devices can go back at once, and a replay stops when it is left or its channel changes', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const c = store.createChannel({ name: 'Busy' });
  const other = store.createChannel({ name: 'Other' });
  const start = Date.now() - 200e3;
  await program(c, 'A', start, start + LENGTH * 1000);
  await program(other, 'B', start, start + LENGTH * 1000);
  stopReplays();
  const open4 = [];
  for (const n of [1, 2, 3]) open4.push(await openReplay(`10.1.1.${n}`, c.id, start));
  open4.push(await openReplay('10.1.1.4', other.id, start));
  const on = (r) => !!peekReplay(replayKey(r));
  await assert.rejects(openReplay('10.1.1.5', c.id, start), { status: 503 });
  open4[1].lastAccess -= 60e3; // paused or gone: makes room
  const fifth = await openReplay('10.1.1.5', c.id, start);
  assert.deepEqual([...open4, fifth].map(on), [true, false, true, true, true]);
  stopIdleReplays(); // a minute's silence isn't the end of it
  fifth.lastAccess -= 400e3;
  stopIdleReplays();
  assert.deepEqual([...open4, fifth].map(on), [true, false, true, true, false]);
  const { ops } = await import('../src/api.js');
  await ops.updateChannel(c, { name: 'Busier' });
  assert.ok(on(open4[0]), 'a new name changes nothing');
  await ops.updateChannel(c, { options: { audioLanguage: 'spa' } });
  assert.deepEqual(open4.map(on), [false, false, false, true], "only the changed channel's");
  await ops.applySettings({ catchup: false });
  assert.ok(!on(open4[3]), 'turned off');
});

test('what was watched is deleted, oldest first, only when the disk runs short', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'st-replay-prune-'));
  const segs = Array.from({ length: 60 }, (_, i) => ({ duration: 6, contentStart: i * 6, name: `p1_${i}.ts`, seq: i, program: 1, index: i }));
  for (const s of segs) fs.writeFileSync(path.join(d, s.name), Buffer.alloc(1000));
  let free = 1e9;
  t.mock.method(fs, 'statfsSync', () => ({ bavail: free, bsize: 1 }));
  const r = Object.create(ReplayRunner.prototype);
  Object.assign(r, { dir: d, programs: new Map(), segments: segs, contentTotal: 360, visible: 0, timeBase: Date.now() - 240e3,
    replay: { until: null, offsets: [{ content: 0, base: 1e12 }] }, view: { n: 1, first: 0, at: 1e12, opened: 0, since: null }, finished: false, maxTarget: 6 });
  r.pruneFiles();
  assert.ok(segs.every((s) => !s.deleted), 'plenty of room');
  free = 100e3; // 160 KB with its own 60: a quarter is 40
  r.prunedAt = 0;
  r.pruneFiles();
  assert.deepEqual(segs.filter((s) => s.deleted).map((s) => s.index), Array.from({ length: 20 }, (_, i) => i));
  assert.match(r.playlist(), /MEDIA-SEQUENCE:20\n/);
  assert.equal(r.seek(1e12 + 30e3, null), false, 'going back to there takes a new stream');
  assert.equal(r.seek(1e12 + 150e3, null), true);
  free = 0; // never what is being watched
  r.view = { n: 3, first: 0, at: 0, opened: 0, since: Date.now() - 240e3 };
  r.prunedAt = 0;
  r.pruneFiles();
  assert.ok(segs.filter((s) => s.contentStart >= 200).every((s) => !s.deleted));
});

test('video that has to be re-encoded is made less far ahead', () => {
  const r = Object.create(ReplayRunner.prototype);
  Object.assign(r, { segments: [], contentTotal: 0, timeBase: null, view: { n: 1, first: 0, since: null } });
  assert.equal(r.encodeBurst(300), 60);
  assert.equal(r.encodeBurst(20), 20, 'a smaller buffer setting stands');
  Object.assign(r, { contentTotal: 285, timeBase: Date.now() });
  assert.equal(r.encodeBurst(15), 4, 'plenty made already');
});

test('falling behind makes the viewer wait, and never skips video', () => {
  const r = Object.create(ReplayRunner.prototype);
  const seg = (i) => ({ duration: 6, contentStart: i * 6, name: `p1_${i}.ts`, seq: i });
  Object.assign(r, { replay: { until: null, offsets: [{ content: 0, base: 1e12 }] }, timeBase: Date.now() - 100e3, visible: 0,
    segments: [0, 1, 2].map(seg), contentTotal: 18, view: { n: 1, first: 0, at: 1e12, opened: 0, since: null }, finished: false });
  assert.equal(r.visibleCount(), 3);
  assert.ok(Math.abs(r.leadSeconds() + 5) < 0.5, `waits near the end of what there is (${r.leadSeconds()})`);
  assert.equal(r.clock(), 1e12 + 18000, 'goes by what has been made, not by the wall clock');
});
