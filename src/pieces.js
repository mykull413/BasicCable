// The channel in pieces, for players that freeze when the video format changes in the middle of a stream (Samsung TVs).
//
// A piece is a run of video in one format, as a playlist of its own that ends where the format changes. The player
// opens the first one, and at its end asks for the next. Programs in the same format follow each other within a
// piece. This only lists what a channel (or a catch-up stream) has already made; nothing here changes either.

import crypto from 'node:crypto';

const JOIN_SECONDS = 25; // a player tuning in starts at least this far before the newest video, so it has plenty to load (30s is published ahead)
// Samsung's player starts a growing playlist at its second segment or later, and ignores EXT-X-START (both tested). So a
// piece first lists one segment, which leaves the beginning as the only place to start, and the rest a moment later.
const OPENING_SECONDS = 1; // a first segment shorter than this is too little to start on, and no loss to skip
const OPENING_MS = 1000;
const READY_SECONDS = 4; // Samsung's player loads this much before it starts, so a first segment this long starts at once
const MIN_JOIN_SECONDS = 22; // worth starting a little later for
const LOW_SECONDS = 20; // while a piece lists less than this, players are told to look for more often
const MAX_OPENINGS = 50;

/** What a player has to be set up for. Copied video keeps its file's format; everything re-encoded is H.264. */
export function videoFormat(video, copied) {
  if (!copied || !video?.codec_name) return 'h264';
  const bits = video.codec_name === 'hevc' && /10/.test(video.pix_fmt || '') ? '10' : '';
  return video.codec_name + bits + (/smpte2084|arib-std-b67/.test(video.color_transfer || '') ? 'hdr' : '');
}

/** Index after the last segment that belongs to the stream (a single past program has an end). */
const limitOf = (runner) => runner.endIndex?.() ?? runner.segments.length;

const formatOf = (runner, seg) => runner.programs.get(seg.program)?.format || 'h264';

/**
 * Where a piece starts: the newest video less a little (`after` null), or the first
 * video in another format after the piece that started at `after`. Null while that hasn't been published.
 */
export function findPiece(runner, { after = null, format = null } = {}) {
  const count = runner.visibleCount();
  const segments = runner.segments.slice(0, limitOf(runner));
  let i;
  if (after != null) {
    i = segments.findIndex((s) => s.seq > after && !s.deleted && formatOf(runner, s) !== format);
  } else {
    const last = segments[count - 1];
    if (!last) return null;
    const join = last.contentStart + last.duration - JOIN_SECONDS;
    // Where publishing is due to have got to: just after tuning in, less than that has been made yet.
    const due = runner.timeBase == null ? 0 : (Date.now() - runner.timeBase) / 1000 + 30;
    const edge = Math.max(due, last.contentStart + last.duration);
    i = segments.findLastIndex((s, n) => n < count && !s.deleted && s.duration >= READY_SECONDS &&
      s.contentStart <= edge - MIN_JOIN_SECONDS && s.contentStart > edge - MIN_JOIN_SECONDS - 15);
    if (i < 0) i = segments.findLastIndex((s) => !s.deleted && s.contentStart <= join);
    if (i < 0) i = segments.findIndex((s) => !s.deleted);
  }
  return i >= 0 && i < count ? { seq: segments[i].seq, format: formatOf(runner, segments[i]) } : null;
}

/** Whether the stream is over after the piece that started at `after`: no other format follows, and nothing more is made. */
export function isLastPiece(runner, { after, format }) {
  const limit = limitOf(runner);
  if (!runner.finished && limit === runner.segments.length) return false;
  return !runner.segments.slice(0, limit).some((s) => s.seq > after && formatOf(runner, s) !== format);
}

/** A name for a piece in links: where it starts, its format, a part that makes each opening its own, and whether it's for tuning in. */
export const pieceName = ({ seq, format, join }) => `${seq}-${format}-${crypto.randomBytes(4).toString('hex')}${join ? 'j' : ''}`;

export function parsePiece(name) {
  const [, seq, format, join] = /^(\d+)-(\w+)-[0-9a-f]{8}(j?)$/.exec(name) || [];
  return format ? { seq: Number(seq), format, join: !!join } : null;
}

/** The piece's playlist. `link` turns a segment into its address. Null when nothing of it is left. */
export function piecePlaylist(runner, name, link, kind = 'video', now = Date.now()) {
  const piece = parsePiece(name);
  if (!piece) return null;
  const count = runner.visibleCount();
  const { segments } = runner;
  const first = segments.findIndex((s) => s.seq >= piece.seq && !s.deleted);
  if (first < 0 || first >= count || formatOf(runner, segments[first]) !== piece.format) return null;
  // It's complete once video in another format has been published after it: what's still waiting in the buffer can be
  // thrown away yet (a skipped program), and something in this format take its place.
  const limit = limitOf(runner);
  let end = first;
  while (end < Math.min(count, limit) && formatOf(runner, segments[end]) === piece.format) end++;
  let shown = end;
  const complete = end < count || (end === limit && (!!runner.finished || limit < segments.length));

  const openings = runner.openings ||= new Map();
  if (!openings.has(name)) {
    openings.set(name, now);
    if (openings.size > MAX_OPENINGS) openings.delete(openings.keys().next().value);
  }
  const opening = now - openings.get(name) < OPENING_MS;
  if (opening) {
    // Tuning in needn't start at an exact moment. So when the first segment is too short to start on, enough is listed
    // after it: the player skips the first and has the rest, where it would otherwise wait to look again.
    const { duration } = segments[first];
    const wanted = piece.join && duration < READY_SECONDS ? duration + READY_SECONDS : OPENING_SECONDS;
    let seconds = 0;
    let n = first;
    while (n < shown && seconds < wanted) seconds += segments[n++].duration;
    shown = n;
  }

  // Players wait about this long before looking for more, so it's the piece's own longest segment, not the channel's.
  // While there's little listed it's 2 seconds whatever the segments' length: with the real one, Samsung's player ran out
  // of video before it looked again (tested).
  const listed = segments.slice(first, shown).reduce((sum, s) => sum + s.duration, 0);
  const target = opening || (!complete && listed < LOW_SECONDS) ? 2 : Math.ceil(Math.max(2, ...segments.slice(first, end).map((s) => s.duration - 0.49)));
  const out = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`, `#EXT-X-MEDIA-SEQUENCE:${segments[first].seq}`,
    `#EXT-X-DISCONTINUITY-SEQUENCE:${(runner.droppedDisc || 0) + segments.slice(0, first + 1).filter((s) => s.disc).length}`];
  for (let i = first; i < shown; i++) {
    if (i > first && segments[i].disc) out.push('#EXT-X-DISCONTINUITY');
    out.push(`#EXTINF:${segments[i].duration.toFixed(3)},`, link(segments[i], kind));
  }
  if (complete && shown === end) out.push('#EXT-X-ENDLIST');
  return out.join('\n') + '\n';
}
