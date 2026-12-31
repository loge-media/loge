// The pieces of a copied film are not where Jellyfin lists them (docs/player.md §2.7e): the list the player gets has the
// one it starts with at its true time.
import { describe, expect, it } from "vitest";
import { AT_PARAM, findPiece, type Piece, putRight, readList, timeOfPiece } from "../src/player/hls-time.ts";
import { initSegment, piece } from "./fakes/mp4.ts";

const list = (n: number, length = 6) =>
  `#EXTM3U\n#EXT-X-TARGETDURATION:${length}\n#EXT-X-MAP:URI="hls1/main/-1.mp4"\n${Array.from({ length: n }, (_, i) => `#EXTINF:${length}.000000, nodesc\nhls1/main/${i}.mp4?x=1\n`).join("")}#EXT-X-ENDLIST\n`;
const pieces = (text: string) => readList(text)?.pieces as Piece[];
const total = (p: Piece[]) => (p.at(-1)?.start ?? 0) + (p.at(-1)?.length ?? 0);

const never = async () => {
  throw new Error("asked");
};

/** A film whose pieces begin at these seconds: finds the one for `at` and says which were asked. */
async function look(begins: number[], at: number) {
  const text = list(begins.length);
  const asked: number[] = [];
  let first: number | null = null;
  const timeOf = async (p: Piece) => {
    const i = Number(/(\d+)\.mp4/.exec(p.uri)?.[1]);
    // Jellyfin would start again for these two, and cut elsewhere.
    first ??= i;
    expect(i, "goes back over old pieces").toBeGreaterThanOrEqual(first);
    expect(i, "leaps too far ahead").toBeLessThanOrEqual((asked.at(-1) ?? i) + 4);
    asked.push(i);
    return begins[i] ?? null;
  };
  const found = await findPiece(pieces(text), at, timeOf, async () => {
    first = null;
    asked.length = 0;
  });
  const right = found ? pieces(putRight(text, [found], at)) : pieces(text);
  /** The piece a player starts with, and how wrong its clock is then. */
  const starts = right.findIndex((p) => p.start + p.length > at);
  return { asked, starts, off: (begins[starts] ?? 0) - (right[starts]?.start ?? 0), right };
}

describe("the piece a player starts with", () => {
  const evenly = Array.from({ length: 100 }, (_, i) => i * 6);

  it.each([
    ["begins a little earlier than listed", evenly.map((t) => (t ? t - 1.875 : 0)), 250, 1],
    ["begins later than the place", evenly.map((t) => (t ? t + 5 : 0)), 250, 2],
    ["is far behind the list, after jumps", evenly.map((t) => (t ? Math.max(1, t - 19) : 0)), 250, 3],
    ["is far ahead of the list", evenly.map((t) => (t ? t + 17 : 0)), 250, 3],
    ["is the film's first, which reaches on", evenly.map((t) => (t ? t + 7.3 : 0)), 8, 2],
    ["is not the first, though Jellyfin would start with that one", evenly, 6.25, 2],
  ])("%s", async (_, begins, at, looks) => {
    const r = await look(begins, at);
    expect(r.off).toBeCloseTo(0, 5);
    expect(begins[r.starts]).toBeLessThanOrEqual(at);
    expect(begins[r.starts + 1]).toBeGreaterThan(at - 6);
    expect(r.asked.length).toBeLessThanOrEqual(looks);
    // the film stays as long as it was, and every piece is listed, in order
    expect(total(r.right)).toBeCloseTo(600, 3);
    expect(r.right).toHaveLength(100);
    expect(Math.min(...r.right.map((p) => p.length))).toBeGreaterThan(0);
  });

  it("is looked at once, and the list left alone, when it is where it should be", async () => {
    const text = list(100);
    let asked = 0;
    const found = await findPiece(
      pieces(text),
      250,
      async (p) => {
        asked++;
        return p.start;
      },
      never,
    );
    expect(asked).toBe(1);
    expect(putRight(text, [found as { index: number; time: number }], 250)).toBe(text);
  });

  it("is not guessed when it does not say, or says something impossible", async () => {
    const all = pieces(list(100));
    expect(await findPiece(all, 250, async () => null, never)).toBeNull();
    expect(await findPiece(all, 250, async () => 9000, never)).toBeNull();
    expect(await findPiece(all, 0, never, never)).toBeNull();
    expect(await findPiece(all, 600, never, never)).toBeNull();
  });

  it("near the end keeps the film's length", async () => {
    const r = await look(
      evenly.map((t) => (t ? t - 3 : 0)),
      599.5,
    );
    expect(r.off).toBeCloseTo(0, 5);
    expect(total(r.right)).toBeLessThan(602);
  });

  it("is found where the film has a keyframe a minute", async () => {
    const keys = Array.from({ length: 10 }, (_, i) => i * 60);
    for (const at of [7, 30, 59.9, 60, 61, 250, 400]) {
      const all = pieces(list(100));
      let run = new Map<number, number>();
      let first = -1;
      const found = await findPiece(
        all,
        at,
        async (p) => {
          const n = all.indexOf(p);
          if (first < 0) run.set(n, keys.findLast((k) => k <= n * 6 + 0.5) ?? 0);
          if (first < 0) first = n;
          for (let i = first + 1; i <= n; i++)
            run.set(i, keys.find((k) => k >= (run.get(i - 1) as number) + 6) ?? 600 + i);
          return run.get(n) ?? null;
        },
        async () => {
          run = new Map();
          first = -1;
        },
      );
      const right = pieces(putRight(list(100), found ? [found] : [], at));
      const starts = right.findIndex((p) => p.start + p.length > at);
      expect(right[starts]?.start, `at ${at}`).toBeCloseTo(run.get(starts) as number, 5);
      expect(right[starts]?.start, `at ${at}`).toBeCloseTo(keys.findLast((k) => k <= at) as number, 5);
      expect(Math.min(...right.map((p) => p.length)), `at ${at}`).toBeGreaterThan(0);
    }
  });

  it("stays where Jellyfin lists it when the times go backwards", () => {
    const text = list(10);
    expect(putRight(text, [{ index: 3, time: 0 }], 20)).toBe(text);
    expect(
      putRight(
        text,
        [
          { index: 2, time: 12 },
          { index: 3, time: 11 },
        ],
        20,
      ),
    ).toBe(text);
  });

  it("raises the longest length the list promises", () => {
    const out = putRight(list(10), [{ index: 2, time: 13.2 }], 29);
    expect(out).toContain("#EXT-X-TARGETDURATION:17");
    expect(out.split("\n")).toHaveLength(list(10).split("\n").length);
  });
});

describe("a piece's time", () => {
  it("is read from the beginning of an MP4 piece", () => {
    expect(timeOfPiece(piece(4, 6), initSegment())).toBe(24);
    const whole = piece(4, 6);
    expect(timeOfPiece(whole.subarray(0, whole.length - 5), initSegment())).toBe(24);
    expect(timeOfPiece(whole.subarray(0, 40), initSegment())).toBeNull();
    expect(timeOfPiece(Buffer.from("no film"), initSegment())).toBeNull();
    expect(timeOfPiece(whole, Buffer.from("no header"))).toBeNull();
    expect(timeOfPiece(whole, initSegment("one", 1.5))).toBe(25.5);
  });

  it("is read from MPEG-TS, without the encoder's ten seconds", () => {
    const packet = (stream: number, seconds: number) => {
      const b = Buffer.alloc(188, 0xff);
      const pts = Math.round(seconds * 90_000);
      Buffer.from([0x47, 0x41, 0x00, 0x10, 0, 0, 1, stream, 0, 0, 0x80, 0x80, 5]).copy(b);
      b[13] = 0x21 | (Math.floor(pts / 2 ** 30) << 1);
      b.writeUInt16BE((((pts >> 15) & 0x7fff) << 1) | 1, 14);
      b.writeUInt16BE(((pts & 0x7fff) << 1) | 1, 16);
      return b;
    };
    const table = Buffer.alloc(188, 0xff);
    table.set([0x47, 0x40, 0x00, 0x10, 0]);
    expect(timeOfPiece(Buffer.concat([table, packet(0xc0, 254.05), packet(0xe0, 254.125)]), null)).toBeCloseTo(
      244.125,
      4,
    );
    expect(timeOfPiece(Buffer.concat([table, packet(0xc0, 254.05)]), null)).toBeNull();
    expect(timeOfPiece(Buffer.from("no film"), null)).toBeNull();
  });
});

it("the name in the address is one an app may use", () => expect(AT_PARAM).toBe("LogeAt"));
