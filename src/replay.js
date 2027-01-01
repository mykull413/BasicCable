// Catch-up: rewinding a channel, and starting a program over, in IPTV players that support it.
//
// A player asks for "this channel from that moment" (the `catchup-source` link in the playlist). It gets a stream of
// its own: a channel runner whose clock starts at that moment in the guide, so it opens the program that was on
// part-way and carries on through the guide from there. The live channel and its other viewers aren't touched.
//
// Everything made for a replay is kept while it's being watched (as far as HLS_DIR has room), so jumping back and
// forth within it only needs a new playlist. A jump outside it starts a new stream at the new moment.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config, log } from './config.js';
import { store } from './db.js';
import { HttpError } from './http.js';
import { ChannelRunner, bufferSpace, ffmpegCaps, leaveLive } from './playout.js';

export const CATCHUP_DAYS = 1; // how far back players may go; the guide itself keeps 48 hours
const MAX_BACK_MS = 48 * 3600e3;
const AHEAD_SECONDS = 300; // made ahead at least, so short skips forward are ready...
const ENCODE_AHEAD_SECONDS = 60; // ...but re-encoding that much at full speed on every jump would tie up the CPU
// A player joining a live playlist starts about three segments from its end, so a replay opens with about that much:
// the moment asked for is then where it starts, also on players that ignore EXT-X-START.
const OPENING_SECONDS = 12;
const PREROLL_SECONDS = 30; // and then runs this far ahead of the viewer, like a live channel
const DRY_SECONDS = 5; // a viewer this far past the last video made has run out of it
const MAX_REPLAYS = 4; // each is an ffmpeg process and a debrid connection
const IDLE_MS = Math.max(config.idleSeconds, 300) * 1000; // a paused player may ask for nothing, so give it a while
const BUSY_MS = 20000; // a replay asked for anything this recently is being watched
const SAME_REQUEST_MS = 10000; // the same link again this soon is the same player opening it, not a new jump
const PRUNE_MS = 10000;
const END_MARGIN_MS = 1000;
const ENDED_MS = 60000; // a program that ended less than this ago counts as still on

export class ReplayRunner extends ChannelRunner {
  /** Plays from `from` (wall clock, ms) on; `until` ends it there, for a single program that's over. */
  constructor(channelId, { from, until = null, ip = null, id = crypto.randomBytes(8).toString('hex') }) {
    // The guide time of a point in the stream is its content position plus the last of these at or before it.
    super(channelId, { replay: { until, offsets: [{ content: 0, base: from }] }, tag: `r${id}` });
    this.id = id;
    this.ip = ip;
    this.view = { n: 1, first: 0, at: from, opened: Date.now(), since: null };
    this.finished = false;
    this.loop.then(() => { this.finished = true; });
  }

  /** Guide time of a content position. */
  timeAt(content) {
    const { offsets } = this.replay;
    let i = offsets.length - 1;
    while (i > 0 && offsets[i].content > content + 0.001) i--;
    return offsets[i].base + content * 1000;
  }

  /** The moment in the guide the next video belongs to. Unlike live, falling behind never skips anything. */
  clock() {
    this.timeBase ??= Date.now();
    return this.timeAt(this.contentTotal);
  }

  bufferWanted() {
    const set = super.bufferWanted();
    return set > 0 ? Math.max(set, AHEAD_SECONDS) : set;
  }

  encodeBurst(burst) { return Math.min(burst, Math.max(4, ENCODE_AHEAD_SECONDS - this.leadSeconds())); }

  /** Content position of the viewer, had they watched without a pause since opening this view. */
  position() {
    const v = this.view;
    const since = v?.since ?? this.timeBase;
    return (v ? this.segments[v.first]?.contentStart ?? 0 : 0) + (since == null ? 0 : Math.max(0, Date.now() - since) / 1000);
  }

  leadSeconds() { return this.timeBase == null ? 0 : this.contentTotal - this.position(); }

  atEnd(lastItem) {
    const { until } = this.replay;
    return until != null && (this.clock() >= until - END_MARGIN_MS || (lastItem != null && lastItem.end >= until - END_MARGIN_MS));
  }

  /** Room the guide left between two programs (a commercial break, a file shorter than its slot) isn't replayed. */
  skipGap(lastItem) {
    const now = this.clock();
    let item = store.epgAt(this.channelId, now);
    if (!item || (lastItem && item.start <= lastItem.start)) item = store.epgAfter(this.channelId, lastItem ? lastItem.start : now);
    if (!item || item.start <= now || item.start > Date.now()) return;
    this.rebase(item.start);
  }

  /** What's made next belongs to this moment in the guide. */
  rebase(time) {
    this.replay.offsets.push({ content: this.contentTotal, base: time - this.contentTotal * 1000 });
  }

  /** Index after the last segment that belongs to this replay. */
  endIndex() {
    const { until } = this.replay;
    if (until == null) return this.segments.length;
    const i = this.segments.findIndex((s) => this.timeAt(s.contentStart) >= until - END_MARGIN_MS);
    return i < 0 ? this.segments.length : i;
  }

  visibleCount() {
    if (this.timeBase == null || !this.view) return 0;
    const first = this.segments[this.view.first];
    if (!first) return 0;
    // Ran dry: the viewer is waiting, not watching, so their clock waits too.
    const dry = this.position() - this.contentTotal - DRY_SECONDS;
    if (dry > 0) this.view.since = (this.view.since ?? this.timeBase) + dry * 1000;
    const watched = this.position() - first.contentStart;
    const due = first.contentStart + watched + Math.min(PREROLL_SECONDS, OPENING_SECONDS + watched);
    const end = this.endIndex();
    this.visible = Math.max(this.visible, this.view.first);
    while (this.visible < end && this.segments[this.visible].contentStart <= due) this.visible++;
    return this.visible;
  }

  /**
   * Show the stream from another moment, if its video has been made and is still here. The player gets a new
   * playlist (a new `view.n`), since a playlist's start can't move back. False when it takes a new stream.
   */
  seek(at, until) {
    if (this.stopped || (this.finished && until !== this.replay.until)) return false;
    if (at === this.view.at && until === this.replay.until && Date.now() - this.view.opened < SAME_REQUEST_MS) return true;
    const i = this.segments.findIndex((s) => this.timeAt(s.contentStart + s.duration) > at);
    if (i < 0 || this.segments[i].deleted || at < this.timeAt(0)) return false;
    this.replay.until = until;
    this.view = { n: this.view.n + 1, first: i, at, opened: Date.now(), since: Date.now() };
    this.visible = i;
    return true;
  }

  playlist(kind = 'video') {
    const count = this.visibleCount();
    let start = this.view.first;
    while (start < count - 1 && this.segments[start].deleted) start++;
    const discBefore = this.segments.slice(0, start).filter((s) => s.disc).length;
    const out = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${this.maxTarget}`,
      `#EXT-X-MEDIA-SEQUENCE:${this.segments[start]?.seq ?? 0}`, `#EXT-X-DISCONTINUITY-SEQUENCE:${discBefore}`];
    if (start === this.view.first) out.push('#EXT-X-START:TIME-OFFSET=0');
    for (const s of this.segments.slice(start, count)) {
      if (s.disc) out.push('#EXT-X-DISCONTINUITY');
      out.push(`#EXTINF:${s.duration.toFixed(3)},`, kind === 'subs' ? `sub/p${s.program}_${s.index}.vtt` : s.name);
    }
    const end = this.endIndex();
    if (count >= end && (this.finished || end < this.segments.length)) out.push('#EXT-X-ENDLIST');
    return out.join('\n') + '\n';
  }

  /** What has been watched stays, for jumping back, until the files take up more than a channel's share of HLS_DIR. */
  pruneFiles() {
    if (!this.view || Date.now() - (this.prunedAt || 0) < PRUNE_MS) return;
    this.prunedAt = Date.now();
    const size = (s) => { try { return fs.statSync(path.join(this.dir, s.name)).size; } catch { return 0; } };
    let bytes = 0;
    for (const s of this.segments) if (!s.deleted) bytes += s.bytes ??= size(s);
    let share;
    try { share = bufferSpace(this.dir, bytes).perChannel; } catch { return; } // free space unknown
    const watching = this.windowStart(this.visibleCount()) - 5;
    for (let i = 0; i < watching && bytes > share; i++) {
      const s = this.segments[i];
      if (s.deleted) continue;
      bytes -= s.bytes;
      this.deleteSegmentFiles(s);
    }
  }
}

// ---------------------------------------------------------------------------

const replays = new Map(); // id -> ReplayRunner

const drop = (r) => { r.stop(); replays.delete(r.id); };

/** `{utc}` and `{utcend}` as players fill them in: seconds (some send milliseconds). Null when it isn't a time. */
export function parseTime(value) {
  const n = Number(value);
  if (!value || !(n > 0)) return null;
  return n > 1e11 ? Math.round(n) : Math.round(n * 1000);
}

/**
 * Where a request ends. Only a single program that's over has an end. Anything else (a program still on, or a
 * rewind, for which players ask for some hours from that moment) carries on through the guide.
 */
export function replayEnd(channelId, at, end, now = Date.now()) {
  if (end == null || end > now - ENDED_MS) return null;
  const item = store.epgAt(channelId, at);
  return item && Math.abs(item.end - end) < 5000 ? item.end : null;
}

/** The replay for this viewer's request: the one they have, moved, or a new one. Null when the guide doesn't reach it. */
export async function openReplay(ip, channelId, at, end = null) {
  const id = Number(channelId);
  const caps = await ffmpegCaps();
  if (!caps.ok) throw new Error(`ffmpeg not available: ${caps.error}`);
  const now = Date.now();
  if (at < now - MAX_BACK_MS) return null;
  let from = Math.min(at, now);
  const next = store.epgAfter(id, from);
  if (!next && !store.epgAt(id, from)) return null;
  // The guide keeps milliseconds and players send whole seconds: a program's start would be the end of the one before.
  if (next && next.start - from < 1000) from = Math.min(next.start, now);
  const until = replayEnd(id, from, end, now);

  const mine = [...replays.values()].filter((r) => r.ip === ip);
  const same = mine.find((r) => r.channelId === id);
  if (same?.seek(from, until)) {
    same.touch(ip);
    return same;
  }
  for (const r of mine) if (r === same || store.getSettings().oneStreamPerIp) drop(r);
  if (replays.size >= MAX_REPLAYS) {
    const idlest = [...replays.values()].sort((a, b) => a.lastAccess - b.lastAccess)[0];
    if (now - idlest.lastAccess < BUSY_MS) throw new HttpError(503, 'Too many catch-up streams are being watched');
    drop(idlest);
  }
  leaveLive(ip);
  const r = new ReplayRunner(id, { from, until, ip });
  r.capsBurst = caps.burst;
  replays.set(r.id, r);
  log.info(`channel ${id}: catch-up for ${ip}, from ${Math.round((now - from) / 1000)}s ago${until ? ', one program' : ''}`);
  return r;
}

/** The replay a playlist or segment link belongs to (`<id>-<view>`), or null once it has stopped or moved. */
export function peekReplay(key, { anyView = false } = {}) {
  const [, id, n] = /^([0-9a-f]+)-(\d+)$/.exec(key) || [];
  const r = replays.get(id);
  return r && !r.stopped && (anyView || r.view.n === Number(n)) ? r : null;
}

export const replayKey = (r) => `${r.id}-${r.view.n}`;

/** Stop a viewer's replays (they tuned in to a live channel), a channel's (its settings changed), or all of them. */
export function stopReplays({ ip = null, channelId = null } = {}) {
  for (const r of replays.values()) {
    if ((ip == null || r.ip === ip) && (channelId == null || r.channelId === Number(channelId))) drop(r);
  }
}

export function stopIdleReplays(now = Date.now()) {
  for (const r of replays.values()) {
    if (now - r.lastAccess <= IDLE_MS) continue;
    log.info(`channel ${r.channelId}: nobody is watching ${r.ip}'s catch-up, stopping`);
    drop(r);
  }
}

export function startReplayReaper() {
  setInterval(() => stopIdleReplays(), 10000).unref?.();
}
