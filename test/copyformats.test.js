import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-formats-'));
process.env.HLS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-formats-hls-'));
const { store } = await import('../src/db.js');
const { ChannelRunner, ffmpegCaps } = await import('../src/playout.js');
const { seedPrepared } = await import('../src/prefetch.js');
const { probe } = await import('../src/probe.js');
const encoders = (() => { try { return execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }); } catch { return ''; } })();
const without = (...names) => { const n = names.find((x) => !encoders.includes(` ${x} `)); return n && `ffmpeg with ${n} not installed`; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = process.env.DATA_DIR;
let server, base;

before(async () => {
  server = http.createServer((req, res) => {
    const data = fs.readFileSync(path.join(dir, path.basename(req.url)));
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0);
    res.writeHead(206, { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${data.length - 1}/${data.length}`, 'content-length': data.length - from });
    res.end(data.subarray(from));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

/** Plays a file on a channel: how often ffmpeg was started, and the video format players find in the first segments. */
async function play(name, ...encode) {
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=40', '-f', 'lavfi', '-i', 'sine=duration=40', '-pix_fmt', 'yuv420p', '-g', '48', ...encode, path.join(dir, name)], { stdio: ['ignore', 'ignore', 'ignore'] });
  const channel = store.createChannel({ name, options: { subtitles: 'off', commercialsPerBreak: 0 } });
  const start = Date.now();
  store.run('INSERT INTO epg(channel_id, start, end, type, meta_id, video_id, title, origin) VALUES (?, ?, ?, ?, ?, ?, ?, \'auto\')', channel.id, start, start + 40e3, 'movie', name, name, name);
  const item = store.get('SELECT * FROM epg WHERE channel_id = ?', channel.id);
  const url = `${base}/${name}`;
  seedPrepared(item, channel, { cand: { url, label: name, resolution: 480, headers: null }, info: await probe(url) });
  const { burst } = await ffmpegCaps();
  const runner = new ChannelRunner(channel.id); // starts playing by itself
  runner.capsBurst = burst;
  let starts = 0;
  const { mainArgs } = runner; // (what comes on after the file, a slate, is started without this)
  runner.mainArgs = (...args) => { starts++; return mainArgs.apply(runner, args); };
  try {
    for (let i = 0; i < 100 && runner.segments.length < 3; i++) await sleep(100);
    assert.ok(runner.segments.length >= 3, `${name} plays`);
    const found = runner.segments.slice(0, 3).map((s) => execFileSync('ffprobe', ['-v', 'quiet', '-select_streams', 'v', '-show_entries', 'stream=codec_name,width', '-of', 'csv=p=0', path.join(runner.dir, s.name)], { encoding: 'utf8' }).trim().split(/,?\s+|,$/)[0]);
    return { starts, video: [...new Set(found)].join() };
  } finally {
    runner.stop();
    await runner.loop;
  }
}

test('H.264 and MPEG-2 are copied', { skip: without('libx264', 'mpeg2video') }, async () => {
  assert.deepEqual(await play('h264.mkv', '-c:v', 'libx264', '-c:a', 'aac'), { starts: 1, video: 'h264,320' });
  assert.deepEqual(await play('mpeg2.mkv', '-c:v', 'mpeg2video', '-c:a', 'aac'), { starts: 1, video: 'mpeg2video,320' });
});

test('AV1, which players cannot find in MPEG-TS, is re-encoded', { skip: without('libsvtav1') }, async () => {
  assert.deepEqual(await play('av1.mkv', '-c:v', 'libsvtav1', '-preset', '12', '-c:a', 'aac'), { starts: 1, video: 'h264,320' });
});

test('VP9 as well', { skip: without('libvpx-vp9') }, async () => {
  assert.deepEqual(await play('vp9.webm', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus'), { starts: 1, video: 'h264,320' });
});

test('MPEG-4 (Xvid, DivX) is re-encoded from the start', { skip: without('mpeg4', 'libmp3lame') }, async () => {
  const xvid = ['-c:v', 'mpeg4', '-bf', '2'];
  assert.deepEqual(await play('xvid.avi', ...xvid, '-c:a', 'libmp3lame'), { starts: 1, video: 'h264,320' }, 'copying fails: no usable timestamps');
  assert.deepEqual(await play('xvid.mp4', ...xvid, '-c:a', 'aac'), { starts: 1, video: 'h264,320' }, 'copied, only the first segment would be readable');
});
