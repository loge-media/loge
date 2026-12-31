// A plain MP4 from the pieces Jellyfin's encoder makes (docs/player.md §2.4.6). Jellyfin converts a film only for playing:
// as HLS, a header ("init") and a fragment for every few seconds. The pieces are written one after the other into one big
// `mdat` box, and the index of a normal MP4 (`moov`) is put behind them, pointing at the samples inside. Nothing is
// converted or copied here, so it takes seconds, and a file that was broken off goes on after its last whole piece.
// The fragments' own headers stay in between as a few bytes nobody points at (1 % at the lowest quality).
import type { FileHandle } from "node:fs/promises";

/** What stands in front of the first piece: `ftyp` and the head of the big `mdat`. */
export const HEAD_BYTES = 48;

/** The pieces are not what this can put together. */
export class Mp4Error extends Error {
  override name = "Mp4Error";
}

interface Box {
  type: string;
  /** the whole box */
  start: number;
  end: number;
  /** its content */
  body: number;
}

/** The boxes in `buf[from, to)`. */
function boxes(buf: Buffer, from = 0, to = buf.length): Box[] {
  const out: Box[] = [];
  for (let at = from; at < to; ) {
    if (at + 8 > to) throw new Mp4Error("box cut off");
    let size = buf.readUInt32BE(at);
    let body = at + 8;
    if (size === 1) {
      if (at + 16 > to) throw new Mp4Error("box cut off");
      size = Number(buf.readBigUInt64BE(at + 8));
      body = at + 16;
    } else if (size === 0) size = to - at;
    const end = at + size;
    if (end < body || end > to) throw new Mp4Error("box cut off");
    out.push({ type: buf.toString("latin1", at + 4, at + 8), start: at, end, body });
    at = end;
  }
  return out;
}

const child = (buf: Buffer, parent: Box, type: string): Box | undefined =>
  boxes(buf, parent.body, parent.end).find((b) => b.type === type);

function need(buf: Buffer, parent: Box, type: string): Box {
  const b = child(buf, parent, type);
  if (!b) throw new Mp4Error(`no ${type}`);
  return b;
}

interface Track {
  id: number;
  timescale: number;
  video: boolean;
  trak: Box;
  /** where the picture or sound starts on the track's own clock, and what comes before it on the film's (`elst`) */
  mediaTime: number;
  empty: number;
  defaults: { duration: number; size: number; flags: number };
}

export interface Init {
  buf: Buffer;
  mvhd: Box;
  /** ticks per second of the film's clock */
  timescale: number;
  tracks: Track[];
}

/** Whether a piece is whole and fits its header. One that does not would make everything behind it unreadable. */
export function checkPiece(buf: Buffer, initBytes: Buffer): void {
  const init = readInit(initBytes);
  const all = boxes(buf);
  let found = false;
  all.forEach((b, i) => {
    if (b.type !== "moof") return;
    const data = all[i + 1];
    // cut off exactly between the list of its samples and the samples
    if (data?.type !== "mdat") throw new Mp4Error("no mdat");
    readFragment(buf.subarray(b.start, b.end), b.start, { from: data.body, to: data.end }, init, emptySamples(init));
    found = true;
  });
  if (!found) throw new Mp4Error("no moof");
}

/** The header of the pieces: which tracks there are and how they are encoded. */
export function readInit(buf: Buffer): Init {
  const moov = boxes(buf).find((b) => b.type === "moov");
  if (!moov) throw new Mp4Error("no moov");
  const mvhd = need(buf, moov, "mvhd");
  const mvex = child(buf, moov, "mvex");
  const trex = new Map<number, Track["defaults"]>();
  for (const b of mvex ? boxes(buf, mvex.body, mvex.end) : []) {
    if (b.type !== "trex") continue;
    trex.set(buf.readUInt32BE(b.body + 4), {
      duration: buf.readUInt32BE(b.body + 12),
      size: buf.readUInt32BE(b.body + 16),
      flags: buf.readUInt32BE(b.body + 20),
    });
  }
  const tracks = boxes(buf, moov.body, moov.end)
    .filter((b) => b.type === "trak")
    .map((trak): Track => {
      const tkhd = need(buf, trak, "tkhd");
      const id = buf.readUInt32BE(tkhd.body + (buf[tkhd.body] === 1 ? 20 : 12));
      const mdia = need(buf, trak, "mdia");
      const mdhd = need(buf, mdia, "mdhd");
      const timescale = buf.readUInt32BE(mdhd.body + (buf[mdhd.body] === 1 ? 20 : 12));
      const hdlr = need(buf, mdia, "hdlr");
      if (!timescale) throw new Mp4Error("no timescale");
      return {
        id,
        timescale,
        video: buf.toString("latin1", hdlr.body + 8, hdlr.body + 12) === "vide",
        trak,
        ...edits(buf, trak),
        defaults: trex.get(id) ?? { duration: 0, size: 0, flags: 0 },
      };
    });
  if (!tracks.length) throw new Mp4Error("no tracks");
  const timescale = buf.readUInt32BE(mvhd.body + (buf[mvhd.body] === 1 ? 20 : 12));
  if (!timescale) throw new Mp4Error("no timescale");
  return { buf, mvhd, timescale, tracks };
}

function edits(buf: Buffer, trak: Box): { mediaTime: number; empty: number } {
  const edts = child(buf, trak, "edts");
  const elst = edts && child(buf, edts, "elst");
  let empty = 0;
  if (elst) {
    const long = buf[elst.body] === 1;
    const n = buf.readUInt32BE(elst.body + 4);
    for (let i = 0, at = elst.body + 8; i < n; i++, at += long ? 20 : 12) {
      const mediaTime = long ? Number(buf.readBigInt64BE(at + 8)) : buf.readInt32BE(at + 4);
      if (mediaTime >= 0) return { mediaTime, empty };
      empty += long ? Number(buf.readBigUInt64BE(at)) : buf.readUInt32BE(at);
    }
  }
  return { mediaTime: 0, empty };
}

/**
 * When a piece's first picture is shown, in seconds of the film. The piece may be cut off behind its index. The encoder
 * writes the time to sort its pictures on top, and the header's edit takes it off again. Null without a picture.
 */
export function pieceTime(head: Buffer, init: Init): number | null {
  const track = init.tracks.find((t) => t.video);
  for (let at = 0; track && at + 8 <= head.length; ) {
    const size = head.readUInt32BE(at);
    if (size < 8 || at + size > head.length) return null;
    if (head.toString("latin1", at + 4, at + 8) === "moof") {
      const moof = boxes(head, at, at + size)[0] as Box;
      for (const traf of boxes(head, moof.body, moof.end)) {
        if (traf.type !== "traf" || head.readUInt32BE(need(head, traf, "tfhd").body + 4) !== track.id) continue;
        const { body } = need(head, traf, "tfdt");
        const dts = head[body] === 1 ? Number(head.readBigInt64BE(body + 4)) : head.readUInt32BE(body + 4);
        const shown = dts + firstOffset(head, need(head, traf, "trun")) - track.mediaTime;
        return shown / track.timescale + track.empty / init.timescale;
      }
    }
    at += size;
  }
  return null;
}

/** How much later than decoded a fragment's first sample is shown. */
function firstOffset(buf: Buffer, trun: Box): number {
  const flags = buf.readUInt32BE(trun.body) & 0xffffff;
  if (!(flags & 0x800)) return 0;
  const before = [0x01, 0x04, 0x100, 0x200, 0x400].filter((f) => flags & f).length;
  const at = trun.body + 8 + 4 * before;
  return buf[trun.body] === 1 ? buf.readInt32BE(at) : buf.readUInt32BE(at);
}

/**
 * Whether two headers describe the same encoding: after a break the encoder starts anew, and its samples must fit the
 * ones that are there. Only what a sample is decoded with counts (`stsd`) and the clocks.
 */
export function sameEncoding(a: Buffer, b: Buffer): boolean {
  const key = (buf: Buffer) => {
    const init = readInit(buf);
    return init.tracks.map((t) => {
      const stbl = need(buf, need(buf, need(buf, t.trak, "mdia"), "minf"), "stbl");
      const stsd = need(buf, stbl, "stsd");
      return `${t.id}:${t.timescale}:${buf.toString("base64", stsd.start, stsd.end)}`;
    });
  };
  return key(a).join() === key(b).join();
}

/** A track's samples, as the index of a normal MP4 lists them. */
class Samples {
  readonly sizes: number[] = [];
  readonly durations: number[] = [];
  /** picture order: shown so much later than decoded */
  readonly offsets: number[] = [];
  /** the samples a player can start from, counted from 1 */
  readonly sync: number[] = [];
  /** samples that lie next to each other in the file: where they start, and how many they are */
  readonly runs: { at: number; count: number }[] = [];
  first: number | null = null;
  /** when the last sample is decoded */
  #last = 0;
  /** where the last run ends in the file */
  #end = -1;

  add(dts: number, s: { at: number; size: number; duration: number; offset: number; sync: boolean }): void {
    if (this.first === null) this.first = dts;
    else {
      // The next sample's time decides how long the last one lasts. An encoder that started again may repeat a little.
      if (dts <= this.#last) return;
      this.durations[this.durations.length - 1] = dts - this.#last;
    }
    this.#last = dts;
    this.sizes.push(s.size);
    this.durations.push(s.duration);
    this.offsets.push(s.offset);
    if (s.sync) this.sync.push(this.sizes.length);
    const run = this.runs.at(-1);
    if (run && this.#end === s.at) run.count++;
    else this.runs.push({ at: s.at, count: 1 });
    this.#end = s.at + s.size;
  }

  /** first to last, on the track's clock */
  get length(): number {
    return this.first === null ? 0 : this.#last - this.first + (this.durations.at(-1) ?? 0);
  }
}

const emptySamples = (init: Init) => new Map(init.tracks.map((t) => [t.id, new Samples()]));

/** More than an hour of sound: no fragment of a few seconds has so many. */
const MAX_SAMPLES = 200_000;

/** Where the samples of one fragment (`moof`, at `start` in the file) lie; all of them within its data (`room`). */
function readFragment(
  buf: Buffer,
  start: number,
  room: { from: number; to: number },
  init: Init,
  all: Map<number, Samples>,
): void {
  const moof = boxes(buf)[0] as Box;
  let next = start; // what a track without an address of its own follows on
  for (const traf of boxes(buf, moof.body, moof.end)) {
    if (traf.type !== "traf") continue;
    const tfhd = need(buf, traf, "tfhd");
    const flags = buf.readUInt32BE(tfhd.body) & 0xffffff;
    const id = buf.readUInt32BE(tfhd.body + 4);
    const track = init.tracks.find((t) => t.id === id);
    const samples = all.get(id);
    if (!track || !samples) throw new Mp4Error("unknown track");
    let at = tfhd.body + 8;
    const word = () => {
      at += 4;
      return buf.readUInt32BE(at - 4);
    };
    let base = flags & 0x020000 ? start : next;
    if (flags & 0x01) {
      // Counted from the start of the piece the fragment came in, which nobody knows here.
      throw new Mp4Error("absolute addresses");
    }
    if (flags & 0x02) at += 4;
    const duration = flags & 0x08 ? word() : track.defaults.duration;
    const size = flags & 0x10 ? word() : track.defaults.size;
    const sampleFlags = flags & 0x20 ? word() : track.defaults.flags;
    const tfdt = need(buf, traf, "tfdt");
    // Below zero for the sound an encoder needs to get going; the first edit leaves it out.
    let dts = buf[tfdt.body] === 1 ? Number(buf.readBigInt64BE(tfdt.body + 4)) : buf.readUInt32BE(tfdt.body + 4);
    for (const trun of boxes(buf, traf.body, traf.end)) {
      if (trun.type !== "trun") continue;
      const f = buf.readUInt32BE(trun.body) & 0xffffff;
      const signed = buf[trun.body] === 1;
      const count = buf.readUInt32BE(trun.body + 4);
      if (count > MAX_SAMPLES) throw new Mp4Error("too many samples");
      at = trun.body + 8;
      if (f & 0x01) {
        base = (flags & 0x020000 ? start : base) + buf.readInt32BE(at);
        at += 4;
      }
      const firstFlags = f & 0x04 ? word() : undefined;
      for (let i = 0; i < count; i++) {
        const d = f & 0x100 ? word() : duration;
        const s = f & 0x200 ? word() : size;
        const own = f & 0x400 ? word() : i === 0 && firstFlags !== undefined ? firstFlags : sampleFlags;
        const o = f & 0x800 ? (signed ? word() | 0 : word()) : 0;
        if (base < room.from || base + s > room.to) throw new Mp4Error("sample outside its piece");
        samples.add(dts, { at: base, size: s, duration: d, offset: o, sync: !(own & 0x10000) });
        dts += d;
        base += s;
      }
      next = base;
    }
  }
}

const u32 = (...n: number[]): Buffer => {
  const b = Buffer.alloc(n.length * 4);
  n.forEach((x, i) => {
    b.writeUInt32BE(x >>> 0, i * 4);
  });
  return b;
};

function box(type: string, ...parts: Buffer[]): Buffer {
  const size = parts.reduce((n, p) => n + p.length, 8);
  return Buffer.concat([u32(size), Buffer.from(type, "latin1"), ...parts]);
}

/** A table of numbers behind a box's version, flags and count. */
const table = (type: string, rows: number[], width: number, version = 0): Buffer =>
  box(type, u32(version << 24, rows.length / width), words(rows));

function words(rows: number[]): Buffer {
  const b = Buffer.alloc(rows.length * 4);
  for (let i = 0; i < rows.length; i++) b.writeUInt32BE((rows[i] as number) >>> 0, i * 4);
  return b;
}

/** The same value many times in a row is written once, with its count. */
function runLengths(values: number[]): number[] {
  const out: number[] = [];
  for (const v of values) {
    if (out.length && out[out.length - 1] === v) out[out.length - 2] = (out[out.length - 2] as number) + 1;
    else out.push(1, v);
  }
  return out;
}

/** A header box as it was, with another length in it. */
function withDuration(buf: Buffer, b: Box, short: number, long: number, value: number): Buffer {
  const out = Buffer.from(buf.subarray(b.start, b.end));
  const at = b.body - b.start;
  if (out[at] === 1) out.writeBigUInt64BE(BigInt(value), at + long);
  else if (value > 0xffffffff) throw new Mp4Error("too long");
  else out.writeUInt32BE(value, at + short);
  return out;
}

const copy = (buf: Buffer, b: Box): Buffer => buf.subarray(b.start, b.end);

function sampleTable(s: Samples, stsd: Buffer): Buffer {
  const stsc: number[] = [];
  s.runs.forEach((run, i) => {
    if (stsc.at(-2) !== run.count) stsc.push(i + 1, run.count, 1);
  });
  const far = s.runs.some((r) => r.at > 0xffffffff);
  const parts = [stsd, table("stts", runLengths(s.durations), 2)];
  if (s.offsets.some((o) => o !== 0))
    parts.push(table("ctts", runLengths(s.offsets), 2, s.offsets.some((o) => o < 0) ? 1 : 0));
  if (s.sync.length < s.sizes.length) parts.push(table("stss", s.sync, 1));
  parts.push(
    table("stsc", stsc, 3),
    box("stsz", u32(0, 0, s.sizes.length), words(s.sizes)),
    far
      ? table(
          "co64",
          s.runs.flatMap((r) => [Math.floor(r.at / 2 ** 32), r.at % 2 ** 32]),
          2,
        )
      : table(
          "stco",
          s.runs.map((r) => r.at),
          1,
        ),
  );
  return box("stbl", ...parts);
}

/** The index for these samples. */
function buildMoov(init: Init, all: Map<number, Samples>): { moov: Buffer; seconds: number } {
  const { buf } = init;
  let longest = 0;
  const traks: Buffer[] = [];
  for (const t of init.tracks) {
    const s = all.get(t.id) as Samples;
    if (s.first === null) {
      if (t.video) throw new Mp4Error("no picture");
      continue;
    }
    const mdia = need(buf, t.trak, "mdia");
    const minf = need(buf, mdia, "minf");
    const start = Math.max(0, t.mediaTime - s.first);
    const shown = Math.round(((s.length - start) * init.timescale) / t.timescale);
    // Pieces that do not start at zero: what is missing in front stays a gap, so picture and sound keep together.
    const gap = t.empty + Math.round((Math.max(0, s.first - t.mediaTime) * init.timescale) / t.timescale);
    longest = Math.max(longest, gap + shown);
    const list = [...(gap ? [gap, 0xffffffff, 0x10000] : []), shown, start, 0x10000];
    const inner = boxes(buf, minf.body, minf.end).map((b) =>
      b.type === "stbl" ? sampleTable(s, copy(buf, need(buf, b, "stsd"))) : copy(buf, b),
    );
    traks.push(
      box(
        "trak",
        withDuration(buf, need(buf, t.trak, "tkhd"), 20, 28, gap + shown),
        box("edts", table("elst", list, 3)),
        box(
          "mdia",
          withDuration(buf, need(buf, mdia, "mdhd"), 16, 24, s.length),
          copy(buf, need(buf, mdia, "hdlr")),
          box("minf", ...inner),
        ),
      ),
    );
  }
  const moov = box("moov", withDuration(buf, init.mvhd, 16, 24, longest), ...traks);
  return { moov, seconds: longest / init.timescale };
}

/** What a new file starts with. The length of the `mdat` is filled in at the end. */
export function head(size = 0): Buffer {
  const ftyp = box("ftyp", Buffer.from("isom", "latin1"), u32(0x200), Buffer.from("isomiso2avc1mp41", "latin1"));
  const mdat = Buffer.alloc(16);
  mdat.writeUInt32BE(1, 0);
  mdat.write("mdat", 4, "latin1");
  mdat.writeBigUInt64BE(BigInt(size), 8);
  return Buffer.concat([ftyp, mdat]);
}

/** A disk that fills up may take only a part, without an error. */
export async function writeAll(file: Pick<FileHandle, "write">, buf: Buffer, at: number): Promise<void> {
  for (let done = 0; done < buf.length; ) {
    const { bytesWritten } = await file.write(buf, done, buf.length - done, at + done);
    if (!bytesWritten) throw Object.assign(new Error("nothing written"), { code: "ENOSPC" });
    done += bytesWritten;
  }
}

async function readAll(file: FileHandle, at: number, size: number): Promise<Buffer> {
  const buf = Buffer.alloc(size);
  for (let done = 0; done < size; ) {
    const { bytesRead } = await file.read(buf, done, size - done, at + done);
    if (!bytesRead) throw new Mp4Error("piece cut off");
    done += bytesRead;
  }
  return buf;
}

/**
 * Makes the pieces in `file` (from HEAD_BYTES to `end`) a finished MP4. Called again after it was cut off, it does the
 * same again.
 */
export async function finish(
  file: FileHandle,
  end: number,
  initBytes: Buffer,
): Promise<{ bytes: number; seconds: number }> {
  const init = readInit(initBytes);
  const all = emptySamples(init);
  const headBuf = Buffer.alloc(16);
  let moof: { start: number; end: number } | null = null;
  for (let at = HEAD_BYTES; at < end; ) {
    const { bytesRead } = await file.read(headBuf, 0, 16, at);
    if (bytesRead < 8) throw new Mp4Error("piece cut off");
    const long = headBuf.readUInt32BE(0) === 1;
    const size = long ? Number(headBuf.readBigUInt64BE(8)) : headBuf.readUInt32BE(0);
    const body = long ? 16 : 8;
    if (size < body || at + size > end) throw new Mp4Error("piece cut off");
    const type = headBuf.toString("latin1", 4, 8);
    if (moof) {
      if (type !== "mdat") throw new Mp4Error("no mdat");
      const buf = await readAll(file, moof.start, moof.end - moof.start);
      readFragment(buf, moof.start, { from: at + body, to: at + size }, init, all);
    }
    moof = type === "moof" ? { start: at, end: at + size } : null;
    at += size;
  }
  if (moof) throw new Mp4Error("no mdat");
  const { moov, seconds } = buildMoov(init, all);
  await file.truncate(end);
  await writeAll(file, moov, end);
  await writeAll(file, head(end - (HEAD_BYTES - 16)), 0);
  await file.sync();
  if ((await file.stat()).size !== end + moov.length) throw new Mp4Error("file cut off");
  return { bytes: end + moov.length, seconds };
}
