// The header of an HLS stream waits for the piece the film starts with, so that Jellyfin starts converting only once.
import type Hls from "hls.js";
import { describe, expect, it } from "vitest";
import { pieceFirst } from "../player/src/features/player/hls-loader.ts";

type Callbacks = Record<"onSuccess" | "onError" | "onTimeout" | "onAbort", (...a: unknown[]) => void>;

/** hls.js with a loader that only notes what it was asked for; the test answers. */
function setup() {
  const asked: { sn: number | string; cb: Callbacks }[] = [];
  class Loader {
    stats: { aborted: boolean } | null = { aborted: false };
    cb: Callbacks | null = null;
    load(context: { frag: { sn: number | string } }, _config: unknown, cb: Callbacks) {
      this.cb = cb;
      asked.push({ sn: context.frag.sn, cb });
    }
    abort() {
      this.cb?.onAbort();
    }
    destroy() {
      this.cb = null;
      this.stats = null;
    }
  }
  const Made = pieceFirst({ DefaultConfig: { loader: Loader } } as unknown as typeof Hls);
  const told: string[] = [];
  const load = (sn: number | "initSegment") => {
    const loader = new Made({} as never);
    const say = (what: string) => () => void told.push(`${sn} ${what}`);
    loader.load(
      { frag: { sn } } as never,
      {} as never,
      { onSuccess: say("came"), onError: say("failed"), onTimeout: say("late"), onAbort: say("dropped") } as never,
    );
    return loader;
  };
  return { load, told, asked, sns: () => asked.map((a) => a.sn) };
}
const settled = () => new Promise((done) => setTimeout(done, 0));

describe("the loader of pieces and headers", () => {
  it("asks for the piece first, and for the header once the piece has come", async () => {
    const { load, told, asked, sns } = setup();
    // hls.js asks in this order, in one go.
    load("initSegment");
    load(16);
    await settled();
    expect(sns()).toEqual([16]);
    asked[0]?.cb.onSuccess();
    await settled();
    expect(sns()).toEqual([16, "initSegment"]);
    asked[1]?.cb.onSuccess();
    expect(told).toEqual(["16 came", "initSegment came"]);
  });

  // hls.js waits ten seconds for an answer, a slow server needs longer. Hearing of the old header while the next try is
  // on its way, hls.js drops that one, too: the film never started.
  it.each([
    ["onError", "failed"],
    ["onTimeout", "late"],
  ] as const)("a header goes down with its piece without a word (%s), and the next try works", async (end, word) => {
    const { load, told, asked, sns } = setup();
    const header = load("initSegment");
    load(16);
    await settled();
    asked[0]?.cb[end]();
    await settled();
    header.abort();
    header.destroy();
    load("initSegment");
    load(16);
    await settled();
    expect(told).toEqual([`16 ${word}`]);
    expect(sns()).toEqual([16, 16]);
    asked[1]?.cb.onSuccess();
    await settled();
    expect(sns()).toEqual([16, 16, "initSegment"]);
  });

  it("asks for a header at once when no piece is on its way", async () => {
    const { load, asked, sns } = setup();
    load(3);
    asked[0]?.cb.onSuccess();
    await settled();
    load("initSegment");
    await settled();
    expect(sns()).toEqual([3, "initSegment"]);
  });

  it("a jump during the start drops the waiting header, says so once, and the next one waits for the new piece", async () => {
    const { load, told, asked, sns } = setup();
    const header = load("initSegment");
    const piece = load(16);
    await settled();
    header.abort();
    header.destroy();
    piece.abort();
    piece.destroy();
    load("initSegment");
    load(36);
    await settled();
    expect(told).toEqual(["initSegment dropped", "16 dropped"]);
    expect(sns()).toEqual([16, 36]);
    asked[1]?.cb.onSuccess();
    await settled();
    expect(sns()).toEqual([16, 36, "initSegment"]);
  });

  it("a stop of both at once, the piece first, says nothing of the header", async () => {
    const { load, told, sns } = setup();
    const header = load("initSegment");
    const piece = load(16);
    await settled();
    piece.abort();
    header.abort();
    await settled();
    expect(told).toEqual(["16 dropped"]);
    expect(sns()).toEqual([16]);
  });

  it("a header that fails after its piece came is reported, and the next try works", async () => {
    const { load, told, asked, sns } = setup();
    load("initSegment");
    load(16);
    await settled();
    asked[0]?.cb.onSuccess();
    await settled();
    asked[1]?.cb.onError();
    load("initSegment");
    load(16);
    await settled();
    asked[2]?.cb.onSuccess();
    await settled();
    expect(told).toEqual(["16 came", "initSegment failed", "16 came"]);
    expect(sns()).toEqual([16, "initSegment", 16, "initSegment"]);
  });

  it("asks for nothing more once the player is gone", async () => {
    const { load, told, sns } = setup();
    const header = load("initSegment");
    const piece = load(16);
    await settled();
    header.destroy();
    piece.destroy();
    await settled();
    expect(sns()).toEqual([16]);
    expect(told).toEqual([]);
  });

  it("two players do not wait for each other", async () => {
    const a = setup();
    const b = setup();
    a.load(16);
    b.load("initSegment");
    await settled();
    expect(b.sns()).toEqual(["initSegment"]);
  });
});
