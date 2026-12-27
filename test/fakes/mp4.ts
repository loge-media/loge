// Pieces of a film as Jellyfin's encoder makes them (fragmented MP4), small enough to read: every sample is a word, one
// for the picture ("V3.0") and one for the sound ("A3.0"). And the way back: which words a finished file's index points at.

const u32 = (...n: number[]): Buffer => {
  const b = Buffer.alloc(n.length * 4);
  n.forEach((x, i) => {
    b.writeUInt32BE(x >>> 0, i * 4);
  });
  return b;
};
const box = (type: string, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, "latin1"), body]);
};
/** Ticks per second, for the film and both tracks. */
const SCALE = 1000;
const VIDEO = 1;
const AUDIO = 2;

/** The header all pieces of one encoder belong to; with a `wait`, both tracks begin so many seconds into the film. */
export function initSegment(encoding = "one", wait = 0): Buffer {
  const trak = (id: number, handler: string) =>
    box(
      "trak",
      box("tkhd", u32(7, 0, 0, id, 0, 0), Buffer.alloc(60)),
      ...(wait ? [box("edts", box("elst", u32(0, 2, wait * SCALE, 0xffffffff, 1 << 16, 0, 0, 1 << 16)))] : []),
      box(
        "mdia",
        box("mdhd", u32(0, 0, 0, SCALE, 0, 0)),
        box("hdlr", u32(0, 0), Buffer.from(handler, "latin1"), Buffer.alloc(13)),
        box("minf", box("dinf"), box("stbl", box("stsd", u32(0, 1), box("fake", Buffer.from(encoding, "latin1"))))),
      ),
    );
  return Buffer.concat([
    box("ftyp", Buffer.from("iso5", "latin1"), u32(0)),
    box(
      "moov",
      box("mvhd", u32(0, 0, 0, SCALE, 0), Buffer.alloc(80)),
      trak(VIDEO, "vide"),
      trak(AUDIO, "soun"),
      box("mvex", box("trex", u32(0, VIDEO, 1, 0, 0, 0)), box("trex", u32(0, AUDIO, 1, 0, 0, 0))),
    ),
  ]);
}

/** Piece `n` of a film cut every `seconds`: two pictures, of which only the first stands by itself, and one sound. */
export function piece(n: number, seconds: number): Buffer {
  const pictures = [`V${n}.0;`, `V${n}.1;;`].map((s) => Buffer.from(s, "latin1"));
  const sound = Buffer.from(`A${n}.0;`, "latin1");
  const ticks = (seconds * SCALE) / 2;
  const start = Buffer.alloc(8);
  start.writeBigInt64BE(BigInt(n * seconds * SCALE));
  const moof = (at: number) =>
    box(
      "moof",
      box("mfhd", u32(0, n)),
      box(
        "traf",
        box("tfhd", u32(0x020008, VIDEO, ticks)),
        box("tfdt", u32(1 << 24), start),
        // address, flags of the first, then size and flags of each
        box("trun", u32(0x000601, 2, at), ...pictures.map((p, i) => u32(p.length, i === 0 ? 0x02000000 : 0x01010000))),
      ),
      box(
        "traf",
        box("tfhd", u32(0x020028, AUDIO, 2 * ticks, 0x02000000)),
        box("tfdt", u32(1 << 24), start),
        box("trun", u32(0x000201, 1, at + Buffer.concat(pictures).length, sound.length)),
      ),
    );
  const head = moof(moof(0).length + 8);
  return Buffer.concat([box("styp", Buffer.from("msdh", "latin1")), head, box("mdat", ...pictures, sound)]);
}

interface Node {
  type: string;
  body: Buffer;
}
function read(buf: Buffer): Node[] {
  const out: Node[] = [];
  for (let at = 0; at < buf.length; ) {
    let size = buf.readUInt32BE(at);
    let head = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(at + 8));
      head = 16;
    }
    if (size < head || at + size > buf.length) throw new Error("broken box");
    out.push({ type: buf.toString("latin1", at + 4, at + 8), body: buf.subarray(at + head, at + size) });
    at += size;
  }
  return out;
}
const down = (buf: Buffer, ...path: string[]): Buffer | undefined => {
  let here: Buffer | undefined = buf;
  for (const type of path) here = here && read(here).find((n) => n.type === type)?.body;
  return here;
};
const numbers = (b: Buffer | undefined, from: number): number[] =>
  b ? Array.from({ length: (b.length - from) / 4 }, (_, i) => b.readUInt32BE(from + i * 4)) : [];

export interface Seen {
  /** the boxes of the file, one after the other */
  boxes: string[];
  seconds: number;
  picture: string;
  sound: string;
  /** pictures a player can start from, counted from 1 */
  sync: number[];
}

/** What a player finds in a finished file. */
export function readMp4(file: Buffer): Seen {
  const moov = down(file, "moov");
  if (!moov) throw new Error("no index");
  const words = read(moov)
    .filter((n) => n.type === "trak")
    .map((trak) => {
      const stbl = down(trak.body, "mdia", "minf", "stbl") as Buffer;
      const sizes = numbers(down(stbl, "stsz"), 12);
      const chunks = numbers(down(stbl, "stco"), 8);
      const map = numbers(down(stbl, "stsc"), 8);
      let text = "";
      let next = 0;
      chunks.forEach((start, i) => {
        let count = 0;
        for (let m = 0; m < map.length; m += 3) if ((map[m] as number) <= i + 1) count = map[m + 1] as number;
        let at = start;
        for (let k = 0; k < count; k++, next++) {
          const size = sizes[next] as number;
          text += file.toString("latin1", at, at + size);
          at += size;
        }
      });
      if (next !== sizes.length) throw new Error("samples nobody points at");
      return { text, sync: numbers(down(stbl, "stss"), 8) };
    });
  const mvhd = down(moov, "mvhd") as Buffer;
  return {
    boxes: read(file).map((n) => n.type),
    seconds: mvhd.readUInt32BE(16) / mvhd.readUInt32BE(12),
    picture: words[0]?.text ?? "",
    sound: words[1]?.text ?? "",
    sync: words[0]?.sync ?? [],
  };
}
