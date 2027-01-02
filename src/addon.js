import fs from 'node:fs';
import { VERSION } from './config.js';
import { store } from './db.js';
import { send, sendFile, baseUrl, clientIp, HttpError } from './http.js';
import { itemLabel } from './scheduler.js';
import { getRunner, peekRunner, tuneIn, mayWatch, skipToNext } from './playout.js';
import { CATCHUP_DAYS, openReplay, parseTime, peekReplay, replayKey, stopReplays } from './replay.js';
import { findPiece, isLastPiece, parsePiece, pieceName, piecePlaylist } from './pieces.js';
import { findStreams } from './picker.js';
import { preparedFor } from './prefetch.js';
import { artUrl, artFile, ensureArt } from './art.js';
import { lineup } from './labels.js';
import { utilityOf, utilityText } from './utilities.js';

const PREFIX = 'basiccable:';
const CATALOG_ID = 'basiccable-channels';

function channelFromId(id) {
  if (!id.startsWith(PREFIX)) return null;
  return store.getChannel(Number(id.slice(PREFIX.length)));
}

function clock(ms) {
  const zone = store.getSettings().timezone;
  try {
    return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: zone });
  } catch {
    return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
}

function mmss(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function nowNext(channel) {
  const now = Date.now();
  const cur = store.epgAt(channel.id, now);
  const next = cur ? store.epgAfter(channel.id, cur.start) : store.epgAfter(channel.id, now);
  return { now, cur, next };
}

/**
 * Stremio keeps catalog rows (and often channel details) for the whole app session, so the tile carries
 * nothing that goes stale: the channel's art and its lineup. What's on now lives in the stream list, which
 * Stremio fetches fresh every time. The details view still gets the current episode's background, which
 * Stremio shows behind the stream list and the loading screen.
 */
/** What a channel is about, for Stremio: its lineup, or what a generated channel shows. */
function channelDescription(channel) {
  const u = utilityOf(channel);
  return u ? utilityText(u).description : lineup(channel.id);
}

function channelMeta(channel, req, full = false) {
  const art = artUrl(baseUrl(req), channel);
  const meta = {
    id: PREFIX + channel.id,
    type: 'tv',
    name: `${channel.number} · ${channel.name}`,
    poster: channel.logo || art,
    posterShape: channel.logo ? 'square' : 'landscape',
    background: art,
    description: channelDescription(channel),
    genres: ['Basic Cable'],
    runtime: 'LIVE',
    // Without videos, Stremio needs defaultVideoId (also on catalog previews) to know which streams to load.
    behaviorHints: { defaultVideoId: PREFIX + channel.id, isLive: true },
  };
  if (full) {
    const cur = store.epgAt(channel.id, Date.now());
    meta.background = cur?.background || cur?.poster || art;
    if (channel.logo) meta.logo = channel.logo;
    meta.releaseInfo = 'Live TV';
  }
  return meta;
}

const NO_CACHE = { 'cache-control': 'no-cache, max-age=0' };

export function registerAddon(router) {
  router.get('/manifest.json', (req, res) => {
    send(res, 200, {
      id: 'community.basiccable.livetv',
      version: VERSION,
      name: 'Basic Cable',
      description: 'Virtual live TV channels built from your own schedule, streamed through your debrid addons.',
      logo: `${baseUrl(req)}/icon.svg`,
      resources: ['catalog', 'meta', 'stream'],
      types: ['tv'],
      idPrefixes: [PREFIX],
      catalogs: [{ type: 'tv', id: CATALOG_ID, name: 'Basic Cable' }],
      behaviorHints: { configurable: true, configurationRequired: false },
    });
  });

  router.get('/configure', (req, res) => send(res, 302, '', { location: `${baseUrl(req)}/` }));

  const catalog = (req, res) => {
    const metas = store.listChannels().filter((c) => c.enabled).map((c) => channelMeta(c, req));
    send(res, 200, { metas }, NO_CACHE);
  };
  router.get(`/catalog/tv/${CATALOG_ID}.json`, catalog);
  router.get(`/catalog/tv/${CATALOG_ID}/:extra.json`, catalog);

  router.get('/meta/tv/:id.json', (req, res, { id }) => {
    const channel = channelFromId(id);
    if (!channel) return send(res, 200, { meta: null });
    send(res, 200, { meta: channelMeta(channel, req, true) }, NO_CACHE);
  });

  router.get('/stream/tv/:id.json', (req, res, { id }) => {
    const channel = channelFromId(id);
    if (!channel) return send(res, 200, { streams: [] });
    const base = baseUrl(req);
    const { now, cur, next } = nowNext(channel);
    const desc = [
      cur ? `▶ ${itemLabel(cur)} · ${mmss((now - cur.start) / 1000)} / ${mmss((cur.end - cur.start) / 1000)}` : 'Nothing on right now',
      next ? `Next ${clock(next.start)}: ${itemLabel(next)}` : '',
    ].filter(Boolean).join('\n');
    // Only `title`: Stremio treats it as an alias of `description`, and sending both makes it reject the stream.
    const streams = [{
      name: `Basic Cable\nLive ${channel.resolution}p`,
      title: desc,
      url: `${base}/live/${channel.id}/index.m3u8`,
      behaviorHints: { bingeGroup: `basiccable-${channel.id}` },
    }];
    if (cur && cur.type !== 'utility') { // a generated channel has no file to start over
      streams.push({
        name: 'Basic Cable\nStart over',
        title: `${itemLabel(cur)} from the beginning (direct debrid link)`,
        url: `${base}/direct/${channel.id}/${cur.id}`,
        behaviorHints: { notWebReady: true, bingeGroup: `basiccable-direct-${channel.id}` },
      });
      // The live stream, after cutting the current program short. The id makes a retried link harmless.
      if (next) {
        streams.push({
          name: 'Basic Cable\nSkip',
          title: `Skip ${itemLabel(cur)}\nand start ${itemLabel(next)} now`,
          url: `${base}/live/${channel.id}/index.m3u8?skip=${cur.id}`,
        });
      }
    }
    send(res, 200, { streams }, NO_CACHE);
  });

  // --- live HLS
  // index.m3u8 is the one "tune in" request: it is always a master playlist, so players refresh video.m3u8
  // afterwards. Everything else checks that this viewer hasn't since tuned in to another channel.
  const M3U8 = { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-cache, no-store' };
  // With subtitles on, an English caption track (filled whenever the current program has a text subtitle).
  // CLOSED-CAPTIONS=NONE: without it ExoPlayer offers an "Unknown" CEA-608 track that is almost always empty.
  const masterPlaylist = (channel, prefix = '') => {
    const subs = (channel.options?.subtitles || 'auto') !== 'off';
    return [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      subs ? `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="${prefix}subs.m3u8"` : null,
      `#EXT-X-STREAM-INF:BANDWIDTH=8000000,CLOSED-CAPTIONS=NONE${subs ? ',SUBTITLES="subs"' : ''}`,
      `${prefix}video.m3u8`,
      '',
    ].filter((l) => l !== null).join('\n');
  };
  const sendSegment = (req, res, file) => {
    let stat;
    try { stat = fs.statSync(file); } catch { throw new HttpError(404, 'Segment gone'); }
    res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': stat.size, 'access-control-allow-origin': '*', 'cache-control': 'max-age=60' });
    if (req.method === 'HEAD') return res.end();
    sendFile(res, file);
  };
  const watching = (req, id) => {
    const ip = clientIp(req);
    if (!mayWatch(ip, id)) throw new HttpError(409, 'This device is now watching another channel');
    return ip;
  };
  const liveRunner = async (id, ip) => {
    const channel = store.getChannel(id);
    if (!channel || !channel.enabled) throw new HttpError(404, 'No such channel');
    const runner = await getRunner(channel.id);
    runner.touch(ip);
    const ok = await runner.waitReady();
    if (!ok) throw new HttpError(503, runner.status.message || 'Channel is still tuning, try again');
    return { channel, runner };
  };

  router.get('/live/:id/index.m3u8', async (req, res, { id }) => {
    const channel = store.getChannel(id);
    if (!channel || !channel.enabled) throw new HttpError(404, 'No such channel');
    const ip = clientIp(req);
    // The "Skip" stream: cut the program it was offered for short first (only on a real GET; Stremio's server
    // sends a HEAD as well, and that must not skip anything). The player is opening the stream afresh, so the
    // channel's stream starts over too: otherwise it would first play the skipped program's last published video.
    const skip = req.method === 'GET' && new URL(req.url, 'http://local').searchParams.get('skip');
    if (skip) await skipToNext(channel.id, skip, { restart: true });
    await getRunner(channel.id);
    tuneIn(ip, channel.id);
    if (store.getSettings().oneStreamPerIp) stopReplays({ ip });
    await liveRunner(channel.id, ip);
    send(res, 200, masterPlaylist(channel), M3U8);
  });
  router.get('/live/:id/video.m3u8', async (req, res, { id }) => {
    const { runner } = await liveRunner(id, watching(req, id));
    send(res, 200, runner.playlist('video'), M3U8);
  });
  router.get('/live/:id/subs.m3u8', async (req, res, { id }) => {
    const { runner } = await liveRunner(id, watching(req, id));
    send(res, 200, runner.playlist('subs'), M3U8);
  });
  router.get('/live/:id/sub/:name', async (req, res, { id, name }) => {
    const ip = watching(req, id);
    const runner = peekRunner(id);
    if (!runner) throw new HttpError(404, 'Channel not running');
    runner.touch(ip);
    send(res, 200, await runner.subtitleSegment(name), { 'content-type': 'text/vtt; charset=utf-8', 'cache-control': 'max-age=60' });
  });

  router.get('/live/:id/:segment', (req, res, { id, segment }) => {
    const ip = watching(req, id);
    const runner = peekRunner(id);
    const file = runner?.segmentPath(segment);
    if (!file) throw new HttpError(404, 'Segment gone');
    runner.touch(ip);
    sendSegment(req, res, file);
  });

  // --- catch-up (see replay.js): the channel from a moment in the past. Players fill in the `catchup-source` link
  // from the playlist below for every rewind and "start over"; what they get back is a stream of their own.
  const VTT = { 'content-type': 'text/vtt; charset=utf-8', 'cache-control': 'max-age=60' };
  const catchUp = async (req, id) => {
    const channel = store.getChannel(id);
    if (!store.getSettings().catchup) throw new HttpError(404, 'Catch-up is turned off');
    if (!channel || !channel.enabled) throw new HttpError(404, 'No such channel');
    if (utilityOf(channel)) throw new HttpError(404, 'This channel is generated live; there is nothing to go back to');
    const q = new URL(req.url, 'http://local').searchParams;
    const at = parseTime(q.get('start'));
    if (at == null) throw new HttpError(400, 'start must be a time, in seconds since 1970');
    if (req.method === 'HEAD') return null; // a player checking the link: nothing to start yet
    const replay = await openReplay(clientIp(req), channel.id, at, parseTime(q.get('end')));
    if (!replay) throw new HttpError(404, 'The guide does not go back that far');
    const key = replayKey(replay);
    replay.touch(clientIp(req));
    const ready = await replay.waitReady();
    if (replay.stopped) throw new HttpError(409, 'This device has asked for something else since');
    if (!ready) throw new HttpError(503, replay.status.message || 'Still getting the stream ready, try again');
    return { channel, replay, key };
  };
  router.get('/catchup/:id/index.m3u8', async (req, res, { id }) => {
    const got = await catchUp(req, id);
    send(res, 200, got ? masterPlaylist(got.channel, `/replay/${got.key}/`) : '', M3U8);
  });
  const replayOf = (req, key, opts) => {
    const replay = peekReplay(key, opts);
    if (!replay) throw new HttpError(404, 'This catch-up stream has ended');
    replay.touch(clientIp(req));
    return replay;
  };
  router.get('/replay/:key/video.m3u8', (req, res, { key }) => send(res, 200, replayOf(req, key).playlist('video'), M3U8));
  router.get('/replay/:key/subs.m3u8', (req, res, { key }) => send(res, 200, replayOf(req, key).playlist('subs'), M3U8));
  router.get('/replay/:key/sub/:name', async (req, res, { key, name }) => {
    send(res, 200, await replayOf(req, key, { anyView: true }).subtitleSegment(name), VTT);
  });
  router.get('/replay/:key/:segment', (req, res, { key, segment }) => {
    const file = replayOf(req, key, { anyView: true }).segmentPath(segment);
    if (!file) throw new HttpError(404, 'Segment gone');
    sendSegment(req, res, file);
  });

  // --- the same live and catch-up streams in pieces that each hold one video format (see pieces.js), for Basic Cable's
  // own Samsung app. `open` answers with the address of a piece and of the `next` request, for when that piece ends.
  const PIECE_WAIT_MS = 15000;
  const sendPiece = async (req, res, runner, base, opts) => {
    const ip = clientIp(req);
    const until = Date.now() + PIECE_WAIT_MS;
    let piece;
    while (!(piece = findPiece(runner, opts)) && !runner.stopped && Date.now() < until) {
      if (opts.after != null && isLastPiece(runner, opts)) throw new HttpError(404, 'Nothing comes after this');
      runner.touch(ip);
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!piece) throw new HttpError(503, 'The next show isn’t ready yet, try again');
    // `at`: the moment in the guide (ms) this piece starts at, in catch-up.
    const at = runner.timeAt ? Math.round(runner.timeAt(runner.segments.find((s) => s.seq === piece.seq).contentStart)) : undefined;
    send(res, 200, { ...piece, at, url: `${base}/${pieceName({ ...piece, join: !nextOf(req) })}/index.m3u8`, next: `${base}/open?after=${piece.seq}&format=${piece.format}` });
  };
  const nextOf = (req) => {
    const q = new URL(req.url, 'http://local').searchParams;
    if (!q.has('after')) return null;
    const after = Number(q.get('after'));
    if (!Number.isInteger(after) || !q.get('format')) throw new HttpError(400, 'after and format belong together');
    return { after, format: q.get('format') };
  };
  const sendPiecePlaylist = (res, runner, name, link, kind) => {
    const text = piecePlaylist(runner, name, link, kind);
    if (!text) throw new HttpError(404, 'This piece is gone');
    send(res, 200, text, M3U8);
  };
  const linkIn = (folder) => (s, kind) => `${folder}/${kind === 'subs' ? `sub/p${s.program}_${s.index}.vtt` : s.name}`;
  // POST, though it changes nothing: a Basic Cable without this address answers a GET with a password prompt on the TV.
  router.post('/app/info', (req, res) => send(res, 200, { pieces: 1, catchup: !!store.getSettings().catchup }));
  router.get('/app/live/:id/open', async (req, res, { id }) => {
    const next = nextOf(req);
    const ip = next ? watching(req, id) : clientIp(req);
    if (!next) {
      const channel = store.getChannel(id);
      if (!channel || !channel.enabled) throw new HttpError(404, 'No such channel');
      await getRunner(channel.id);
      tuneIn(ip, channel.id);
      if (store.getSettings().oneStreamPerIp) stopReplays({ ip });
    }
    const { channel, runner } = await liveRunner(id, ip);
    await sendPiece(req, res, runner, `/app/live/${channel.id}`, next || {});
  });
  router.get('/app/live/:id/:piece/index.m3u8', (req, res, { id, piece }) => {
    watching(req, id);
    const channel = store.getChannel(id);
    if (!channel || !parsePiece(piece)) throw new HttpError(404, 'No such piece');
    send(res, 200, masterPlaylist(channel), M3U8);
  });
  for (const kind of ['video', 'subs']) {
    router.get(`/app/live/:id/:piece/${kind}.m3u8`, async (req, res, { id, piece }) => {
      const { runner } = await liveRunner(id, watching(req, id));
      sendPiecePlaylist(res, runner, piece, linkIn(`/live/${Number(id)}`), kind);
    });
    router.get(`/app/replay/:key/:piece/${kind}.m3u8`, (req, res, { key, piece }) =>
      sendPiecePlaylist(res, replayOf(req, key), piece, linkIn(`/replay/${key}`), kind));
  }
  router.get('/app/catchup/:id/open', async (req, res, { id }) => {
    const got = await catchUp(req, id);
    if (!got) return send(res, 200, '');
    const first = got.replay.segments[got.replay.view.first];
    await sendPiece(req, res, got.replay, `/app/replay/${got.key}`, { after: first.seq - 1, format: null });
  });
  router.get('/app/replay/:key/open', async (req, res, { key }) => {
    const next = nextOf(req);
    if (!next) throw new HttpError(400, 'after and format are needed');
    await sendPiece(req, res, replayOf(req, key), `/app/replay/${key}`, next);
  });
  router.get('/app/replay/:key/:piece/index.m3u8', (req, res, { key, piece }) => {
    const channel = store.getChannel(replayOf(req, key).channelId);
    if (!channel || !parsePiece(piece)) throw new HttpError(404, 'No such piece');
    send(res, 200, masterPlaylist(channel), M3U8);
  });

  // "Start over": redirect straight to the best debrid link for that guide item.
  router.get('/direct/:id/:epgId', async (req, res, { id, epgId }) => {
    const channel = store.getChannel(id);
    const item = channel && store.get('SELECT * FROM epg WHERE id = ? AND channel_id = ?', Number(epgId), channel.id);
    if (!item) throw new HttpError(404, 'That program is no longer in the guide');
    if (item.type === 'utility') throw new HttpError(404, 'This channel is generated live; there is no file to start over');
    const best = preparedFor(item, channel)?.cand || (await findStreams(item, channel))[0];
    if (!best) throw new HttpError(404, 'No cached debrid stream found');
    send(res, 302, '', { location: best.url });
  });

  // --- IPTV-style outputs for other players (VLC, Kodi, TiviMate, Jellyfin...)
  router.get('/playlist.m3u', (req, res) => {
    const base = baseUrl(req);
    const lines = [`#EXTM3U x-tvg-url="${base}/epg.xml"`];
    const { catchup } = store.getSettings();
    for (const c of store.listChannels().filter((x) => x.enabled)) {
      const logo = c.logo || artUrl(base, c);
      const back = catchup && !utilityOf(c)
        ? ` catchup="default" catchup-days="${CATCHUP_DAYS}" catchup-source="${base}/catchup/${c.id}/index.m3u8?start={utc}&end={utcend}"` : '';
      lines.push(`#EXTINF:-1 tvg-id="basiccable.${c.id}" tvg-chno="${c.number}" tvg-name="${c.name}" tvg-logo="${logo}" group-title="Basic Cable"${back},${c.name}`);
      lines.push(`${base}/live/${c.id}/index.m3u8`);
    }
    send(res, 200, lines.join('\n') + '\n', { 'content-type': 'audio/x-mpegurl; charset=utf-8' });
  });

  router.get('/epg.xml', (req, res) => {
    const base = baseUrl(req);
    const x = (s) => String(s ?? '').replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch]));
    const t = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
    const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<tv generator-info-name="Basic Cable">'];
    const channels = store.listChannels().filter((c) => c.enabled);
    for (const c of channels) {
      out.push(`  <channel id="basiccable.${c.id}"><display-name>${x(c.name)}</display-name><display-name>${c.number}</display-name><icon src="${x(c.logo || artUrl(base, c))}"/></channel>`);
    }
    const now = Date.now();
    const back = store.getSettings().catchup ? CATCHUP_DAYS * 24 : 6; // hours
    for (const c of channels) {
      for (const r of store.epgRange(c.id, now - back * 3600e3, now + 48 * 3600e3)) {
        out.push(`  <programme start="${t(r.start)}" stop="${t(r.end)}" channel="basiccable.${c.id}">`);
        out.push(`    <title>${x(r.title)}</title>`);
        if (r.episode_title) out.push(`    <sub-title>${x(r.episode_title)}</sub-title>`);
        if (r.description) out.push(`    <desc>${x(r.description)}</desc>`);
        if (r.season != null) out.push(`    <episode-num system="xmltv_ns">${r.season - 1}.${r.episode - 1}.</episode-num>`);
        if (r.poster) out.push(`    <icon src="${x(r.poster)}"/>`);
        out.push(`    <category>${r.type === 'movie' ? 'Movie' : r.type === 'utility' ? ({ 'utility:weather': 'Weather', 'utility:sports': 'Sports', 'utility:aircraft': 'Aviation' }[r.meta_id] || 'News') : 'Series'}</category>`);
        out.push('  </programme>');
      }
    }
    out.push('</tv>');
    send(res, 200, out.join('\n'), { 'content-type': 'application/xml; charset=utf-8' });
  });

  // Channel art (see art.js). The file name carries a version key, so it can be cached forever.
  router.get('/art/:file', async (req, res, { file }) => {
    const m = file.match(/^(\d+)-([0-9a-f]+)\.png$/);
    const c = m && store.getChannel(Number(m[1]));
    if (!c) throw new HttpError(404, 'No such channel');
    if (file !== artFile(c)) return send(res, 302, '', { location: artUrl(baseUrl(req), c) }); // renamed since
    const path = await ensureArt(c);
    const stat = fs.statSync(path);
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': stat.size, 'cache-control': 'public, max-age=31536000, immutable', 'access-control-allow-origin': '*' });
    if (req.method === 'HEAD') return res.end();
    sendFile(res, path);
  });
  // Older playlists linked an SVG logo; send them to the art.
  router.get('/logo/:id.svg', (req, res, { id }) => {
    const c = store.getChannel(id);
    if (!c) throw new HttpError(404, 'No such channel');
    send(res, 302, '', { location: artUrl(baseUrl(req), c) });
  });
}
