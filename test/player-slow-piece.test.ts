// A server that converts slowly (docs/player.md §2.7e): a piece may take longer than the usual patience as long as the
// encoder gets on in the film, and one that hangs still ends.
import { describe, expect, it } from "vitest";
import { diagnose, type StallFacts } from "../player/src/features/player/diagnose.ts";
import { Headway, Retries } from "../player/src/features/player/headway.ts";
import { harness, IDS } from "./fakes/jellyfin.ts";

const PIECE = `/jf/videos/${IDS.film}/hls1/main/0.mp4?PlaySessionId=${"c".repeat(32)}`;
const PATIENCE = 150;
const never = new Promise<void>(() => {});
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("a piece that takes long", () => {
  it("is waited for while the encoder gets on", async () => {
    const h = harness({}, { mediaPatienceMs: PATIENCE });
    const cookie = await h.login();
    let at = 0;
    h.jf.state.reached = () => (at += 0.1);
    h.jf.state.piece = pause(5 * PATIENCE);
    const res = await h.get(PIECE, cookie);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("SEGMENT");
  });

  it.each([
    ["stands still", () => 1.5],
    ["has not begun", () => null],
  ])("ends when the encoder %s", async (_, reached) => {
    const h = harness({}, { mediaPatienceMs: PATIENCE });
    const cookie = await h.login();
    h.jf.state.reached = reached;
    h.jf.state.piece = never;
    const began = Date.now();
    expect((await h.get(PIECE, cookie)).status).toBe(504);
    expect(Date.now() - began).toBeGreaterThanOrEqual(PATIENCE - 5);
    // three looks, a third of the time apart
    expect(h.jf.calls.filter((c) => c.path === "/Sessions").length).toBeLessThanOrEqual(3);
  });

  it("ends when Jellyfin does not say what the encoder does", async () => {
    const h = harness({}, { mediaPatienceMs: PATIENCE });
    const cookie = await h.login();
    h.jf.state.reached = () => {
      throw new Error("no");
    };
    h.jf.state.piece = never;
    expect((await h.get(PIECE, cookie)).status).toBe(504);
  });

  it("asks nobody about a piece that comes at once", async () => {
    const h = harness({}, { mediaPatienceMs: PATIENCE });
    const cookie = await h.login();
    expect((await h.get(PIECE, cookie)).status).toBe(200);
    await pause(PATIENCE);
    expect(h.jf.calls.some((c) => c.path === "/Sessions")).toBe(false);
  });
});

describe("the encoder before the first picture", () => {
  it("is found although nothing plays yet", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.reached = () => 0.4;
    const res = await h.get(`/api/items/${IDS.film}/play-health?ps=${"c".repeat(32)}&fps=25`, cookie);
    expect(await res.json()).toEqual({ transcode: { speed: 0.2, reached: 0.4, videoDirect: false, hardware: false } });
  });

  it("works as long as it is somewhere else each time", () => {
    const way = new Headway();
    expect(way.works(0)).toBe(false);
    expect(way.note(null, 0)).toBe(false);
    expect(way.note(0, 1000)).toBe(true);
    expect(way.note(0, 15_000)).toBe(false);
    expect(way.works(15_000)).toBe(true);
    expect(way.works(22_000)).toBe(false);
    expect(way.note(0.2, 23_000)).toBe(true);
    // a jump back
    expect(way.note(0.1, 24_000)).toBe(true);
  });

  it("is what the player says, in place of a server that is too slow", () => {
    const facts: StallFacts = {
      ...{ online: true, bitrate: 2_000_000, bandwidth: 50_000_000, fillRate: 0, remote: false, first: true },
      server: { speed: 0.4, videoDirect: false, hardware: false },
    };
    const d = diagnose(facts);
    expect(d).toMatchObject({ cause: "server", reason: "server-first", lower: true, other: true });
    // a quick one needs no lower quality
    expect(diagnose({ ...facts, server: { speed: 3, videoDirect: false, hardware: true } })).toMatchObject({
      ...{ reason: "server-first", lower: false, other: false },
    });
    // … and when the line is what is slow, the piece is on its way
    const thin = { ...facts, bandwidth: 1_000_000 };
    expect(diagnose({ ...thin, server: { speed: 3, videoDirect: false, hardware: true } }).reason).toBe(
      "device-bandwidth",
    );
    expect(diagnose(thin).reason).toBe("server-first");
    expect(diagnose({ ...facts, first: false }).reason).toBe("server-slow");
    expect(diagnose({ ...facts, online: false }).reason).toBe("offline");
  });
});

describe("requests for a piece that fail in the browser", () => {
  const MINUTE = 60_000;
  it("are repeated three times, a little later each time, for a connection that broke", () => {
    const r = new Retries();
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      waits.push(r.pause);
      expect(r.again(null, i * MINUTE)).toBe(true);
    }
    expect(waits).toEqual([2000, 4000, 6000]);
    expect(r.again(null, 3 * MINUTE)).toBe(false);
    r.came();
    expect(r.again(null, 4 * MINUTE)).toBe(true);
  });

  it("are repeated for as long as the encoder gets on, ten minutes at most, also after a long pause", () => {
    const r = new Retries();
    r.came();
    // the first one fails an hour after the last piece came
    for (let i = 0; i < 10; i++) expect(r.again(i / 10, 60 * MINUTE + i * MINUTE)).toBe(true);
    const more = [10, 11, 12, 13].map((i) => r.again(i / 10, 60 * MINUTE + i * MINUTE));
    expect(more).toEqual([true, true, true, false]);
  });

  it("end when the encoder stands still", () => {
    const r = new Retries();
    const all = [0, 1, 2, 3, 4].map((i) => r.again(1.5, i * MINUTE));
    expect(all).toEqual([true, true, true, true, false]);
  });
});
