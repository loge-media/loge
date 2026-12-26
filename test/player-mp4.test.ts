// A normal MP4 out of the pieces of an encoder (src/player/mp4.ts): the index must point at every sample, once.
import { mkdtempSync, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkPiece, finish, HEAD_BYTES, head, Mp4Error, sameEncoding, writeAll } from "../src/player/mp4.ts";
import { initSegment, piece, readMp4 } from "./fakes/mp4.ts";

async function film(pieces: Buffer[], init = initSegment()) {
  const path = join(mkdtempSync(join(tmpdir(), "loge-mp4-")), "film.mp4");
  const file = await open(path, "w+");
  try {
    await file.write(head(), 0, HEAD_BYTES, 0);
    let end = HEAD_BYTES;
    for (const p of pieces) {
      await file.write(p, 0, p.length, end);
      end += p.length;
    }
    const done = await finish(file, end, init);
    // once more, as after a restart in the middle of it
    expect(await finish(file, end, init)).toEqual(done);
    return { ...done, ...readMp4(readFileSync(path)), size: readFileSync(path).length };
  } finally {
    await file.close();
  }
}

describe("putting the pieces together", () => {
  it("lists every sample once, in order, and where a player can start", async () => {
    const f = await film([piece(0, 3), piece(1, 3), piece(2, 3)]);
    expect(f.boxes).toEqual(["ftyp", "mdat", "moov"]);
    expect(f.picture).toBe("V0.0;V0.1;;V1.0;V1.1;;V2.0;V2.1;;");
    expect(f.sound).toBe("A0.0;A1.0;A2.0;");
    expect(f.sync).toEqual([1, 3, 5]);
    expect(f.seconds).toBe(9);
    expect(f.bytes).toBe(f.size);
  });

  it("takes a piece that comes twice only once", async () => {
    const f = await film([piece(0, 3), piece(1, 3), piece(1, 3), piece(2, 3)]);
    expect(f.picture).toBe("V0.0;V0.1;;V1.0;V1.1;;V2.0;V2.1;;");
    expect(f.seconds).toBe(9);
  });

  it("refuses what is cut off or is no piece", async () => {
    const whole = piece(0, 3);
    expect(() => checkPiece(whole, initSegment())).not.toThrow();
    expect(() => checkPiece(whole.subarray(0, whole.length - 1), initSegment())).toThrow(Mp4Error);
    const samples = whole.indexOf("mdat") - 4;
    expect(() => checkPiece(whole.subarray(0, samples), initSegment())).toThrow(Mp4Error);
    expect(() => checkPiece(Buffer.from("<html>not found</html>"), initSegment())).toThrow(Mp4Error);
    expect(() => checkPiece(whole.subarray(0, 12), initSegment())).toThrow(Mp4Error);
    await expect(film([whole, whole.subarray(0, 60)])).rejects.toThrow(Mp4Error);
    await expect(film([])).rejects.toThrow(Mp4Error);
  });

  it("refuses samples that lie outside their piece, and more of them than can be", async () => {
    // where the first picture's table says: how many, where, then size and flags of each
    const broken = (word: number, value: number) => {
      const buf = Buffer.from(piece(0, 3));
      buf.writeUInt32BE(value, buf.indexOf("trun") + 8 + word * 4);
      return buf;
    };
    const { length } = piece(0, 3);
    for (const [what, buf] of [
      ["a size beyond its end", broken(2, length)],
      ["an address behind it", broken(1, length + 8)],
      ["an address in its header", broken(1, 8)],
      ["billions of samples", broken(0, 0xffffffff)],
    ] as const) {
      expect(() => checkPiece(buf, initSegment()), what).toThrow(Mp4Error);
      await expect(film([buf, piece(1, 3)]), what).rejects.toThrow(Mp4Error);
    }
  });

  it("writes on when the disk takes only a part, and gives up when it takes nothing", async () => {
    const got = Buffer.alloc(10);
    const slow = (most: () => number) =>
      ({
        write: async (buf: Buffer, from: number, length: number, at: number) => ({
          bytesWritten: buf.copy(got, at, from, from + Math.min(most(), length)),
        }),
      }) as unknown as Parameters<typeof writeAll>[0];
    await writeAll(
      slow(() => 3),
      Buffer.from("01234567"),
      2,
    );
    expect(got.toString("latin1")).toBe("\0\x0001234567");
    let left = 2;
    await expect(
      writeAll(
        slow(() => (left-- > 0 ? 3 : 0)),
        Buffer.from("01234567"),
        0,
      ),
    ).rejects.toMatchObject({ code: "ENOSPC" });
  });

  it("knows an encoder that makes something else", () => {
    expect(sameEncoding(initSegment(), initSegment())).toBe(true);
    expect(sameEncoding(initSegment(), initSegment("two"))).toBe(false);
  });
});
