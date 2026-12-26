// Streams a debrid service does not have yet (docs/player.md §2.7j): the clip is not played as the film, and once the film is
// there Jellyfin is made to forget the clip it remembers.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../src/ctx.ts";
import { ClipsToForget, isLessThan, isMoreThan } from "../src/player/clips.ts";
import { isPlaceholder } from "../src/player/runtime.ts";
import { askForClips, forgetClip } from "../src/wire/clips.ts";
import { harness, hex, IDS, TOKEN } from "./fakes/jellyfin.ts";

type Harness = ReturnType<typeof harness>;
const TICKS = 600_000_000;
const ROW = hex(0xe7a);
const CLIP = { RunTimeTicks: 0.5 * TICKS, Bitrate: 2_000_000, ETag: ROW };
const play = (h: Harness, cookie: string, itemId: string = IDS.streamFilm, mediaSourceId: string = IDS.streamSource) =>
  h.post(`/api/items/${itemId}/play`, { mediaSourceId, profile: {}, maxBitrate: 1e7, subtitleIndex: -1 }, cookie);
const internal = (h: Harness, path: string, body?: unknown) =>
  h.player.internal.request(path, {
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });

describe("what is a clip", () => {
  const min = (n: number) => n * TICKS;
  it("goes by the title's length, and is careful with episodes", () => {
    expect(isPlaceholder(min(0.5), min(90), "Movie")).toBe(true);
    expect(isPlaceholder(min(9), min(90), "Movie")).toBe(true);
    expect(isPlaceholder(min(44), min(90), "Movie")).toBe(false);
    expect(isPlaceholder(min(7), min(22), "Episode")).toBe(false);
    expect(isPlaceholder(min(0.5), min(22), "Episode")).toBe(true);
    expect(isPlaceholder(min(1), min(1.5), "Episode")).toBe(false);
    for (const unknown of [null, undefined, 0]) {
      expect(isPlaceholder(unknown, min(90), "Movie")).toBe(false);
      expect(isPlaceholder(min(0.5), unknown, "Movie")).toBe(false);
    }
  });

  it("goes by the bytes for what is there now", () => {
    const clip = { RunTimeTicks: 30 * 1e7, Bitrate: 2_147_707 };
    expect(isMoreThan(8_053_823, clip)).toBe(false);
    expect(isMoreThan(700_000_000, clip)).toBe(true);
    expect(isMoreThan(8_053_823, { RunTimeTicks: 30 * 1e7 })).toBe(false);
    expect(isMoreThan(700_000_000, { RunTimeTicks: 30 * 1e7 })).toBe(true);
    const film = { RunTimeTicks: min(90), Bitrate: 2_000_000 };
    expect(isLessThan(8_053_823, film)).toBe(true);
    expect(isLessThan(900_000_000, film)).toBe(false);
    expect(isLessThan(1, { RunTimeTicks: min(90) })).toBe(false);
  });
});

describe("playing", () => {
  it("does not play the clip, and asks the source once", async () => {
    const h = harness();
    const cookie = await h.login();
    expect((await play(h, cookie)).status).toBe(200);
    h.jf.state.source = CLIP;
    const res = await play(h, cookie);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "version-unavailable", detail: "not-ready" });
    expect(h.jf.calls.filter((c) => /\/stream\./.test(c.path))).toHaveLength(1);
  });

  it("does not take a film's word for it that Jellyfin saw once, when the name says that it is not ready", async () => {
    const h = harness();
    const cookie = await h.login();
    const film = { RunTimeTicks: 90 * TICKS, Bitrate: 8_000_000 };
    h.jf.state.original.data = "c".repeat(400_000);
    h.jf.state.source = { ...film, Name: "🚀 FHD 🎬 Quiet Harbor (2003) ⚡Ready" };
    expect((await play(h, cookie)).status).toBe(200);
    h.jf.state.source = { ...film, Name: "🚀 FHD 🎬 Quiet Harbor (2003) ❌ Not Ready" };
    const res = await play(h, cookie);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ detail: "not-ready" });
    // the mark can be old: the film is there
    h.jf.state.source = { ...h.jf.state.source, Bitrate: 100 };
    expect((await play(h, cookie)).status).toBe(200);
  });

  it("plays a short file of the user's own", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    const res = await play(h, cookie, IDS.film, IDS.source);
    expect(await res.json()).toMatchObject({ runtimeTicks: 0.5 * TICKS });
  });

  it("knows a stream next to such a file by its path, and keeps every other path to itself", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = { ...CLIP, Path: "/stub" };
    expect((await play(h, cookie, IDS.film, IDS.source)).status).toBe(422);
    h.jf.state.source = { ...CLIP, Path: "/media/a film.mkv" };
    const res = await play(h, cookie, IDS.film, IDS.source);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("a film");
  });

  it("does not wait long for a source that says nothing", async () => {
    const h = harness();
    const cookie = await h.login();
    const media = vi.spyOn(h.player.services.downloads, "originalSize");
    h.jf.state.source = CLIP;
    await play(h, cookie);
    expect(media.mock.calls[0]?.[5]).toBeLessThanOrEqual(10_000);
  });

  it("has Jellyfin forget the clip once the film is there, and plays it", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    h.jf.state.original.data = "f".repeat(40_000_000);
    const asked = internal(h, "/internal/clips?wait=30");
    const playing = play(h, cookie);
    expect(await (await asked).json()).toEqual({ clips: [{ itemId: IDS.streamFilm, rowId: ROW }] });
    h.jf.state.source = {};
    await internal(h, "/internal/clips", { rowId: ROW, ok: true });
    const res = await playing;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ mediaSourceId: IDS.streamSource });
  });

  it("finds the version again when Jellyfin has a new id for it, and says so", async () => {
    const h = harness();
    const cookie = await h.login();
    const name = (mark: string) => `🚀 FHD\n🎬 Quiet Harbor (2003)\n📦 5 GB\n${mark} 🔍Some add-on`;
    h.jf.state.source = { ...CLIP, Name: name("❌ Not Ready") };
    h.jf.state.original.data = "f".repeat(40_000_000);
    const asked = internal(h, "/internal/clips?wait=30");
    const playing = play(h, cookie);
    await asked;
    const Id = hex(0xe7b);
    h.jf.state.versions = [
      { Id: hex(0xe7c), Name: "Another one", MediaStreams: [] },
      { Id, Name: name("⚡Ready"), MediaStreams: [] },
    ];
    h.jf.state.source = { Id, Name: name("⚡Ready") };
    await internal(h, "/internal/clips", { rowId: ROW, ok: true });
    const res = await playing;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ mediaSourceId: Id });
    expect(h.jf.state.playbackBodies.at(-1)).toMatchObject({ MediaSourceId: Id });
  });

  it("does not wait for a controller that is not there, or could not do it", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    h.jf.state.original.data = "f".repeat(40_000_000);
    expect((await play(h, cookie)).status).toBe(422);
    const asked = internal(h, "/internal/clips?wait=30");
    const playing = play(h, cookie);
    await asked;
    await internal(h, "/internal/clips", { rowId: ROW, ok: false });
    expect((await playing).status).toBe(422);
  });
});

describe("the list for the controller", () => {
  it("needs the controller's secret", async () => {
    const h = harness();
    expect((await h.player.internal.request("/internal/clips")).status).toBe(401);
    expect((await h.get("/internal/clips")).status).toBe(404);
  });

  it("answers at once when there is something, gives up on a silent controller, and asks once per stream", async () => {
    const clips = new ClipsToForget(Date.now, 20);
    const clip = { itemId: hex(1), rowId: hex(2) };
    expect(await clips.forget(clip)).toBe(false);
    expect(await clips.next(0, new AbortController().signal)).toEqual([]);
    const both = [clips.forget(clip), clips.forget(clip)];
    expect(await clips.next(1000, new AbortController().signal)).toEqual([clip]);
    expect(await Promise.all(both)).toEqual([false, false]);
    expect(await clips.next(0, new AbortController().signal)).toEqual([]);
    // a controller that goes away in the middle of its question leaves nothing behind
    const ctl = new AbortController();
    const cut = clips.next(60_000, ctl.signal);
    ctl.abort();
    expect(await cut).toEqual([]);
  });
});

describe("the controller", () => {
  let close = () => {};
  afterEach(() => {
    close();
    vi.restoreAllMocks();
  });

  /** Jellyfin and the player in one. */
  async function world(row: Record<string, unknown> | null, open: unknown[] = []) {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => {
        body += d;
      });
      req.on("end", () => {
        const line = `${req.method} ${req.url}`;
        seen.push(body ? `${line} ${body}` : line);
        const say = (status: number, x?: unknown) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(x === undefined ? "" : JSON.stringify(x));
        };
        if (req.url === "/System/Info") return say(200, {});
        if (req.url === "/Users") return say(200, [{ Id: hex(8) }, { Id: hex(9), Policy: { IsAdministrator: true } }]);
        if (req.url?.startsWith("/internal/clips")) return say(200, req.method === "GET" ? { clips: open } : {});
        if (req.url?.startsWith("/Videos/MergeVersions")) return say(400, "at least two");
        if (req.method === "DELETE") return say(204);
        return row ? say(200, row) : say(404);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    close = () => server.close();
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const secrets = { has: () => true, get: () => "k".repeat(32) };
    const ctx = { url: () => url, secrets, native: { playerInternal: url } } as unknown as Ctx;
    return { ctx, changes: () => seen.filter((l) => /^(DELETE|POST)/.test(l)) };
  }
  const clip = { itemId: hex(1), rowId: hex(2) };
  // as Gelato 0.26.27 shows one: its own tag is not among them
  const stream = { Path: "/stub", ProviderIds: { Stremio: "tt9900001" }, Tags: [] };
  const gone = [`DELETE /Items/${hex(2)}?userId=${hex(9)}`, `POST /Videos/MergeVersions?ids=${hex(1)}`];

  it("deletes the row as an administrator and has the title's streams asked for anew", async () => {
    const w = await world({ Id: hex(2), ...stream, RunTimeTicks: CLIP.RunTimeTicks });
    expect(await forgetClip(w.ctx, clip)).toBe(true);
    expect(w.changes()).toEqual(gone);
  });

  it.each([
    ["the title itself", { itemId: hex(2), rowId: hex(2) }, { ...stream, RunTimeTicks: 1 }],
    ["a file of a title Gelato knows", clip, { ...stream, Path: "/data/movies/short.mkv", RunTimeTicks: 1 }],
    ["what is not Gelato's", clip, { ...stream, ProviderIds: { Imdb: "tt9900001" }, RunTimeTicks: 1 }],
    ["what it knows nothing about", clip, { RunTimeTicks: 1 }],
    ["a film", clip, { ...stream, RunTimeTicks: 90 * TICKS }],
  ])("never deletes %s", async (_, what, row) => {
    const w = await world({ Id: hex(2), ...row });
    expect(await forgetClip(w.ctx, what)).toBe(false);
    expect(w.changes()).toEqual([]);
  });

  it("tells the player how it went, also when it did not", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await world({ ...stream, RunTimeTicks: 1 }, [clip]);
    expect(await askForClips(w.ctx, 0)).toBe(0);
    expect(w.changes()).toEqual([...gone, `POST /internal/clips {"rowId":"${hex(2)}","ok":true}`]);
    close();
    const none = await world(null, [clip]);
    await askForClips(none.ctx, 0);
    expect(none.changes()).toEqual([`POST /internal/clips {"rowId":"${hex(2)}","ok":false}`]);
  });
});
