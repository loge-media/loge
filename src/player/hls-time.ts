// The true time of a copied film's pieces (docs/player.md §2.7e). Jellyfin can cut a film it only repacks at keyframes, but
// lists pieces of equal length without looking: the piece listed at 246 s may begin at 244.1 s, or at 259 s. Every player
// takes the list's word for the piece it starts with. Its clock is wrong from then on, by up to a keyframe's distance and
// more, and with it the subtitles, the resume point and where a jump lands. The pieces themselves carry the right time. So
// for the place a player starts at, the piece is found that has it, and the list is put right there. Nothing is converted
// for it: the player needs that piece in any case.
import { Mp4Error, pieceTime, readInit } from "./mp4.ts";

/** In an address of a playlist: the second of the film the player is about to start at. It goes no further than here. */
export const AT_PARAM = "LogeAt";
/** And how many seconds before that it begins to load, when it does: WebKit wants up to 18 of them. */
export const LEAD_PARAM = "LogeLead";
/** So much of a piece has its first times in it. */
export const HEAD_OF_PIECE = 128 * 1024;
/** Jellyfin's encoder writes MPEG-TS ten seconds late (`-max_delay 5000000`, twice). */
const TS_DELAY = 10;
/** Below this nobody notices, and a film that is converted has its pieces that exactly where they are listed. */
const EXACT = 0.1;
/** The shortest a piece is listed. */
const SHORTEST = 0.1;
/** The least a piece is listed when those before a place have to give way. */
const LEAST = 0.01;
/** Two are the rule: the one that is listed there, and its neighbour. */
const LOOKS = 8;
/** Jellyfin starts at the last keyframe up to half a second behind the place where the piece is listed. */
const BEGINS_BY = 0.5;
/** For a piece further ahead Jellyfin does not wait: it starts again there, and cuts elsewhere. */
const AHEAD = 4;
/** More pieces than any lead has in it. */
const MANY = 12;
/** An encoder that begins further off than this does not begin at a keyframe there, but goes by a clock this does not know. */
const ODD = 120;

export interface Piece {
  uri: string;
  start: number;
  length: number;
}

/** A piece and the second it really begins at. */
export interface Known {
  index: number;
  time: number;
}

const EXTINF = /^#EXTINF:([0-9.]+)/;

/** The pieces of a playlist and their header; null for one that lists other playlists. */
export function readList(text: string): { pieces: Piece[]; init: string | null } | null {
  const pieces: Piece[] = [];
  let length: number | null = null;
  let start = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const m = EXTINF.exec(line);
    if (m) length = Number(m[1]);
    else if (line && !line.startsWith("#") && length !== null) {
      pieces.push({ uri: line, start, length });
      start += length;
      length = null;
    }
  }
  if (!pieces.length || !Number.isFinite(start)) return null;
  return { pieces, init: /^#EXT-X-MAP:.*?URI="([^"]*)"/m.exec(text)?.[1] ?? null };
}

/**
 * The last piece that begins at `at` or before, and when it really begins. `timeOf` asks the piece itself, one by one ahead:
 * for a piece before the one it started with, Jellyfin starts again and cuts at other places. That is `afresh`: from there on
 * an encoder of its own is asked, for the pieces of two do not fit together. Null: nothing to put right, or no telling.
 */
export async function findPiece(
  pieces: Piece[],
  at: number,
  timeOf: (piece: Piece) => Promise<number | null>,
  afresh: () => Promise<void>,
): Promise<Known | null> {
  const end = pieces.at(-1);
  if (!end || at <= 0 || at >= end.start + end.length) return null;
  const usual = (end.start + end.length) / pieces.length;
  let index = Math.max(
    0,
    pieces.findLastIndex((p) => p.start + BEGINS_BY <= at),
  );
  let first = index;
  let below: Known | null = null;
  let above = pieces.length;
  for (let look = 0; look < LOOKS && index > (below?.index ?? -1) && index < above; look++) {
    if (index < first) {
      await afresh();
      first = index;
      above = pieces.length;
    }
    const piece = pieces[index] as Piece;
    const said = await timeOf(piece);
    if (said === null || (index === first && Math.abs(said - piece.start) > ODD)) return null;
    // The film's first piece begins with it.
    const time = index ? said : 0;
    // So few keyframes that all before it would have to fit into no time: then the film's first piece is the one.
    if (index && time < index * LEAST) {
      index = 0;
      continue;
    }
    const off = Math.abs(at - time) / usual;
    if (time <= at) {
      below = { index, time };
      // Listed right, or begun so shortly before that no other can have begun since.
      if (Math.abs(time - piece.start) < EXACT && at < piece.start + piece.length) break;
      if (at - time < Math.min(piece.length, usual)) break;
      index = Math.min(above - 1, index + Math.min(AHEAD, Math.max(1, Math.floor(off))));
    } else {
      above = index;
      index = Math.max((below?.index ?? -1) + 1, index - Math.max(1, Math.ceil(off)));
    }
  }
  return below;
}

/**
 * The same playlist with the pieces that are `known` where they really are, the last of them reaching past `at`. The pieces
 * before and behind them give way; they stay as many, and the film as long as it was.
 */
export function putRight(text: string, known: Known[], at: number): string {
  const list = readList(text);
  const [first, last] = [known[0], known.at(-1)];
  if (!list || !first || !last || !list.pieces[last.index]) return text;
  const { pieces } = list;
  const right = known.every((k) => Math.abs((pieces[k.index]?.start ?? 0) - k.time) < EXACT);
  const end = pieces[last.index] as Piece;
  if (right && at < end.start + end.length) return text;
  const starts = pieces.map((p) => p.start);
  const step = Math.min(SHORTEST, first.time / (2 * first.index || 1));
  for (let i = first.index - 1; i > 0; i--)
    starts[i] = Math.min(starts[i] as number, (starts[i + 1] ?? 0) - step, first.time - step);
  for (const { index, time } of known) starts[index] = time;
  const past = Math.max(at + 1, last.time + SHORTEST);
  for (let i = last.index + 1; i < pieces.length; i++)
    starts[i] = Math.max(starts[i] as number, i === last.index + 1 ? past : (starts[i - 1] as number) + SHORTEST);
  const tail = pieces.at(-1) as Piece;
  starts.push(Math.max(tail.start + tail.length, (starts.at(-1) as number) + SHORTEST));
  const lengths = pieces.map((_, i) => (starts[i + 1] as number) - (starts[i] as number));
  // Times that go backwards: then rather Jellyfin's list.
  if (lengths.some((x) => !(x > 0))) return text;
  let i = 0;
  return text
    .split("\n")
    .map((line) => {
      if (EXTINF.test(line)) return line.replace(EXTINF, `#EXTINF:${(lengths[i++] ?? 0).toFixed(6)}`);
      const target = /^#EXT-X-TARGETDURATION:(\d+)/.exec(line);
      if (target) return `#EXT-X-TARGETDURATION:${Math.max(Number(target[1]), Math.ceil(Math.max(...lengths)))}`;
      return line;
    })
    .join("\n");
}

/** The pieces from `at - lead` to `at`, and when they really begin; one after the other, as the player loads them, too. */
export async function findPieces(
  pieces: Piece[],
  at: number,
  lead: number,
  timeOf: (piece: Piece) => Promise<number | null>,
  afresh: () => Promise<void>,
): Promise<Known[]> {
  if (at <= 0) return [];
  const from = at - lead;
  const first = from > 0 ? await findPiece(pieces, from, timeOf, afresh) : { index: 0, time: 0 };
  if (!first) return [];
  // The film's first piece begins with it, no question. But it has to be asked for before the others.
  if (lead && from <= 0) await timeOf(pieces[0] as Piece);
  const known = [first];
  while (lead && known.length < MANY) {
    const { index, time } = known.at(-1) as Known;
    const next = pieces[index + 1];
    const begins = next ? await timeOf(next) : null;
    if (begins === null || begins <= time || begins > at) break;
    known.push({ index: index + 1, time: begins });
  }
  return known;
}

/** When the picture of a piece begins in the film, from its first bytes and, for MP4, its header. */
export function timeOfPiece(head: Buffer, init: Buffer | null): number | null {
  try {
    if (init) return pieceTime(head, readInit(init));
  } catch (err) {
    if (err instanceof Mp4Error || err instanceof RangeError) return null;
    throw err;
  }
  const time = tsTime(head);
  return time === null ? null : time - TS_DELAY;
}

/** The first time stamp of the picture in MPEG-TS, in seconds. */
function tsTime(buf: Buffer): number | null {
  for (let at = 0; at + 188 <= buf.length; at += 188) {
    if (buf[at] !== 0x47) return null;
    // only a packet something begins in, behind the head's own extension
    if (!((buf[at + 1] as number) & 0x40)) continue;
    const parts = ((buf[at + 3] as number) >> 4) & 3;
    if (!(parts & 1)) continue;
    const pes = at + 4 + (parts & 2 ? 1 + (buf[at + 4] as number) : 0);
    if (pes + 14 > at + 188 || buf.readUIntBE(pes, 3) !== 1) continue;
    const picture = ((buf[pes + 3] as number) & 0xf0) === 0xe0;
    if (!picture || !((buf[pes + 7] as number) & 0x80)) continue;
    const high = ((buf[pes + 9] as number) >> 1) & 7;
    return (high * 2 ** 30 + (buf.readUInt16BE(pes + 10) >> 1) * 2 ** 15 + (buf.readUInt16BE(pes + 12) >> 1)) / 90_000;
  }
  return null;
}
