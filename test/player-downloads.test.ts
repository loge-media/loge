// Films to take along (docs/player.md §2.4.6): what can be had, converting one after the other, breaks, room on the disk,
// whose they are, and loading the file with `Range`.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  type Download,
  type DownloadOptions,
  DownloadOptionsSchema,
  type DownloadRequest,
  DownloadSchema,
  DownloadsSchema,
} from "../src/player/contracts.ts";
import { choicesOf } from "../src/player/download-look.ts";
import { DISK_FREE, fileName, KEEP_LOADED_MS, KEEP_MS, MAX_WAITING } from "../src/player/downloads.ts";
import { PLAYING_MS } from "../src/player/playing.ts";
import { parseRange } from "../src/player/routes/downloads.ts";
import { harness, hex, IDS, testSettings, USERS } from "./fakes/jellyfin.ts";
import { readMp4 } from "./fakes/mp4.ts";

type Harness = ReturnType<typeof harness>;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WHOLE = "V0.0;V0.1;;V1.0;V1.1;;V2.0;V2.1;;V3.0;V3.1;;V4.0;V4.1;;";
const SMALL: DownloadRequest = { itemId: IDS.film, mediaSourceId: IDS.source, maxBitrate: 1_000_000 };
const ORIGINAL: DownloadRequest = { ...SMALL, maxBitrate: null };

const downloads = (h: Harness) => h.player.services.downloads;
const files = (h: Harness) => {
  const dir = join(h.dir, "downloads");
  return existsSync(dir) ? readdirSync(dir).filter((f) => f !== "downloads.json") : [];
};
const ask = (h: Harness, cookie: string, body: DownloadRequest = SMALL) => h.post("/api/downloads", body, cookie);
async function asked(h: Harness, cookie: string, body?: DownloadRequest): Promise<Download> {
  const res = await ask(h, cookie, body);
  if (res.status !== 200) throw new Error(`refused: ${res.status} ${await res.text()}`);
  return DownloadSchema.parse(await res.json());
}
async function shown(h: Harness, cookie: string, id: string): Promise<Download> {
  const res = await h.get(`/api/downloads/${id}`, cookie);
  if (res.status !== 200) throw new Error(`gone: ${res.status}`);
  return DownloadSchema.parse(await res.json());
}
const listed = async (h: Harness, cookie: string) =>
  DownloadsSchema.parse(await (await h.get("/api/downloads", cookie)).json()).downloads;
const load = (h: Harness, cookie: string, id: string, headers: Record<string, string> = {}) =>
  h.request(`/api/downloads/${id}/file`, { headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } });
const remove = (h: Harness, cookie: string, id: string) =>
  h.request(`/api/downloads/${id}`, {
    method: "DELETE",
    headers: { Cookie: cookie, "Content-Type": "application/json", Origin: "http://player.test" },
    body: "{}",
  });
const refusal = async (res: Response) => ({ status: res.status, ...((await res.json()) as object) });

/** Holds the encoder at piece `n` until it is let go. */
function holdAt(h: Harness, n: number) {
  let go = () => {};
  const gate = new Promise<void>((r) => {
    go = r;
  });
  const there = new Promise<void>((r) => {
    h.jf.state.onPiece = async (k) => {
      if (k !== n) return undefined;
      r();
      await gate;
      return undefined;
    };
  });
  return {
    there,
    go: () => {
      h.jf.state.onPiece = null;
      go();
    },
  };
}
/** What Jellyfin was asked to convert, request by request. */
const conversions = (h: Harness) =>
  h.jf.state.playbackBodies.filter(
    (b) => (b as { DeviceProfile?: { Name?: string } }).DeviceProfile?.Name === "Loge download",
  ) as Record<string, unknown>[];

describe("what can be had", () => {
  it("offers sizes below the file's own, the original, and the household's language", async () => {
    const h = harness();
    const cookie = await h.login();
    expect(await (await h.get("/api/config")).json()).toMatchObject({ downloads: true });
    const res = await h.get(`/api/items/${IDS.film}/downloads`, cookie);
    const o: DownloadOptions = DownloadOptionsSchema.parse(await res.json());
    expect(o.choices.map((c) => [c.maxBitrate, c.height, c.exact, c.container])).toEqual([
      [null, 1080, true, "mkv"],
      [2_000_000, 720, false, "mp4"],
      [1_000_000, 480, false, "mp4"],
    ]);
    expect(o.choices[0]?.bytes).toBe(4_200_000_000);
    // 90 minutes at 1 Mbit/s, and a little for the file itself
    expect(o.choices[2]?.bytes).toBe(688_500_000);
    expect(o.audioIndex).toBe(1);
    expect(o.suggestedSubtitle).toBe(3);
    const english = await h.get(`/api/items/${IDS.film}/downloads?audio=en`, cookie);
    expect(((await english.json()) as DownloadOptions).audioIndex).toBe(2);
  });

  it("takes an episode in the language of its series, not in the one this user picked last", async () => {
    const h = harness();
    const cookie = await h.login();
    const [series, episode] = [hex(0x9a1), hex(0x9a2)];
    const audio = ["eng", "jpn"].map((Language, i) => ({ Type: "Audio", Index: i + 1, Language }));
    const source = {
      ...{ Id: hex(0x9a3), Protocol: "File", Container: "mkv", DefaultAudioStreamIndex: 1 },
      MediaStreams: [{ Type: "Video", Index: 0, Codec: "h264", Width: 1920, Height: 1080 }, ...audio],
    };
    h.jf.state.catalogue = [
      { Id: series, Type: "Series", Name: "Invented Show", OriginalLanguage: "ja" },
      { Id: episode, Type: "Episode", LocationType: "FileSystem", SeriesId: series, MediaSources: [source] },
    ];
    const res = await h.get(`/api/items/${episode}/downloads`, cookie);
    expect(DownloadOptionsSchema.parse(await res.json()).audioIndex).toBe(2);
  });

  it("touches no subtitle unless one is asked for", async () => {
    const h = harness();
    const cookie = await h.login();
    await h.get(`/api/items/${IDS.film}/downloads`, cookie);
    const d = await asked(h, cookie);
    await downloads(h).idle();
    expect(d).toMatchObject({ subtitle: null, burnedIn: false, subtitleUrl: null });
    expect(h.jf.state.playbackBodies.length).toBeGreaterThanOrEqual(3);
    for (const b of h.jf.state.playbackBodies) expect(b).toMatchObject({ SubtitleStreamIndex: -1 });
    expect(h.jf.calls.filter((c) => c.path.includes("/Subtitles/"))).toEqual([]);
  });

  it("takes a size from the list only, and a track the version has", async () => {
    const h = harness();
    const cookie = await h.login();
    for (const [body, detail] of [
      [{ ...SMALL, maxBitrate: 1_234_567 }, "maxBitrate"],
      [{ ...SMALL, audioIndex: 3 }, "audioIndex"],
      [{ ...SMALL, subtitleIndex: 1 }, "subtitleIndex"],
    ] as const)
      expect(await refusal(await ask(h, cookie, body))).toMatchObject({ status: 400, error: "bad-request", detail });
    expect(files(h)).toEqual([]);
  });

  it("one size per picture, none that is hardly smaller, and no conversion without a length", () => {
    const o = { height: 1080, bitrate: 20_000_000, seconds: 100, size: null, ext: "mkv", convert: true };
    const caps = (x: Partial<typeof o>) => choicesOf({ ...o, ...x }).map((c) => c.maxBitrate);
    expect(caps({})).toEqual([null, 8_000_000, 2_000_000, 1_000_000]);
    expect(caps({ height: 720, bitrate: 5_000_000 })).toEqual([null, 2_000_000, 1_000_000]);
    expect(caps({ height: 480, bitrate: 1_000_000 })).toEqual([null]);
    expect(caps({ convert: false })).toEqual([null]);
    expect(caps({ seconds: 0 })).toEqual([null]);
    // guessed from the bitrate when the source does not say
    expect(choicesOf(o)[0]).toMatchObject({ bytes: 250_000_000, exact: false });
  });

  it("follows what Jellyfin lets the account do", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.policy = { EnableVideoPlaybackTranscoding: false };
    const o = (await (await h.get(`/api/items/${IDS.film}/downloads`, cookie)).json()) as DownloadOptions;
    expect(o.choices.map((c) => c.maxBitrate)).toEqual([null]);
    expect((await ask(h, cookie)).status).toBe(400);
    h.jf.state.policy = { EnableContentDownloading: false };
    for (const res of [await h.get(`/api/items/${IDS.film}/downloads`, cookie), await ask(h, cookie, ORIGINAL)])
      expect(await refusal(res)).toMatchObject({ status: 403, error: "forbidden", detail: "downloads" });
  });

  it("is off with no room given to it", async () => {
    const h = harness({ downloads: { maxBytes: 0 } });
    const cookie = await h.login();
    expect(await (await h.get("/api/config")).json()).toMatchObject({ downloads: false });
    expect((await h.get(`/api/items/${IDS.film}/downloads`, cookie)).status).toBe(503);
    expect((await ask(h, cookie)).status).toBe(503);
  });

  it("a title is a series, unknown, or not for this profile: not found", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.hidden.add(`ada:${IDS.film}`);
    for (const id of [IDS.series, IDS.film, "0".repeat(32), "nonsense"])
      expect((await h.get(`/api/items/${id}/downloads`, cookie)).status, id).toBe(404);
    expect((await ask(h, cookie)).status).toBe(404);
    expect((await h.get(`/api/items/${IDS.film}/downloads`)).status).toBe(401);
  });
});

/** A minute in Jellyfin's ticks. The titles are 90 of them long. */
const TICKS = 600_000_000;
const STREAM: DownloadRequest = { itemId: IDS.streamFilm, mediaSourceId: IDS.streamSource, maxBitrate: 1_000_000 };
/** Half a minute, as a debrid service sends it while it does not have the film. */
const CLIP = { RunTimeTicks: 0.5 * TICKS, Bitrate: 2_000_000, ETag: hex(0xe7a) };
const CLIP_BYTES = "c".repeat(100);

describe("a source that gives a clip instead of the film", () => {
  /** Ten seconds at a time would be many: the next look, and what comes of it. */
  async function later(h: Harness, ms: number) {
    h.advance(ms);
    downloads(h).tick();
    await downloads(h).idle();
  }
  const looks = (h: Harness) => h.jf.calls.filter((c) => /\/stream\./.test(c.path)).length;

  it("can be asked for all the same: guessed sizes, no tracks, and it says that it waits", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = { ...CLIP, Name: "🚀 FHD\n🎬 Quiet Harbor (2003)\n📦 9 GB\n❌ Not Ready 🔍Some add-on" };
    h.jf.state.original.data = CLIP_BYTES;
    const res = await h.get(`/api/items/${IDS.streamFilm}/downloads`, cookie);
    const o = DownloadOptionsSchema.parse(await res.json());
    expect(o).toMatchObject({ pending: true, audio: [], subtitles: [], audioIndex: null, remote: true });
    // 9 GB in 90 minutes
    expect(o.choices.map((c) => [c.maxBitrate, c.height, c.exact, Math.round((c.bytes ?? 0) / 1e6)])).toEqual([
      [null, 1080, false, 9000],
      [8_000_000, 1080, false, 5508],
      [2_000_000, 720, false, 1377],
      [1_000_000, 480, false, 689],
    ]);
    const d = await asked(h, cookie, { ...STREAM, audioLanguage: "en" });
    expect(d).toMatchObject({ state: "queued", waiting: "retry", detail: "not-ready", progress: 0, secondsLeft: null });
    expect(d).toMatchObject({ audio: null, url: null, error: null });
    // asked for twice is one
    expect((await asked(h, cookie, { ...STREAM, audioLanguage: "en" })).id).toBe(d.id);
    await downloads(h).idle();
    expect(conversions(h)).toEqual([]);
    expect(files(h)).toEqual([]);
    // any time
    expect((await remove(h, cookie, d.id)).status).toBe(200);
    expect(await listed(h, cookie)).toEqual([]);
  });

  it("starts by itself once the film is there, with its tracks", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    h.jf.state.original.data = CLIP_BYTES;
    const d = await asked(h, cookie, { ...STREAM, audioLanguage: "en" });
    const original = await asked(h, cookie, { ...STREAM, maxBitrate: null });
    expect(original).toMatchObject({ state: "queued", detail: "not-ready", url: null });
    await later(h, MINUTE);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", detail: "not-ready" });
    h.jf.state.source = {};
    await later(h, 3 * MINUTE);
    await later(h, 3 * MINUTE);
    expect(await shown(h, cookie, d.id)).toMatchObject({
      ...{ state: "ready", detail: null, waiting: null, audio: { index: 1, language: "en" } },
    });
    expect(await shown(h, cookie, original.id)).toMatchObject({ state: "ready", exact: true });
    expect((await load(h, cookie, original.id)).status).toBe(200);
  });

  it("one in another language is another one, and one that has arrived stays the same", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    h.jf.state.original.data = CLIP_BYTES;
    const wish = (audioLanguage: string) => asked(h, cookie, { ...STREAM, audioLanguage });
    const [en, de] = [await wish("en"), await wish("de")];
    expect(de.id).not.toBe(en.id);
    expect((await wish("en")).id).toBe(en.id);
    h.jf.state.source = {};
    await later(h, MINUTE);
    expect(await shown(h, cookie, en.id)).toMatchObject({ state: "ready", audio: { language: "en" } });
    // the service has thrown it away since
    h.jf.state.source = CLIP;
    expect((await wish("en")).id).toBe(en.id);
  });

  it("takes a guessed size when the film has arrived since, and is smaller than that", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = { RunTimeTicks: 90 * TICKS, Bitrate: 1_500_000 };
    const o = DownloadOptionsSchema.parse(await (await h.get(`/api/items/${IDS.streamFilm}/downloads`, cookie)).json());
    const d = await ask(h, cookie, { ...STREAM, maxBitrate: 8_000_000, audioLanguage: "en" });
    expect(d.status, JSON.stringify(o.choices)).toBe(200);
    h.jf.state.policy = { EnableVideoPlaybackTranscoding: false };
    expect((await ask(h, cookie, { ...STREAM, maxBitrate: 2_000_000 })).status).toBe(400);
  });

  it("takes no room until it is there, and says when there is none left then", async () => {
    // room for one and a half
    const h = harness({ downloads: { maxBytes: 1_000_000_000 } });
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    h.jf.state.original.data = CLIP_BYTES;
    const d = await asked(h, cookie, STREAM);
    h.jf.state.source = {};
    const { there, go } = holdAt(h, 0);
    const other = await asked(h, cookie);
    await there;
    h.advance(MINUTE);
    downloads(h).tick();
    await vi.waitFor(async () =>
      expect(await shown(h, cookie, d.id)).toMatchObject({ state: "failed", error: "storage" }),
    );
    go();
    await downloads(h).idle();
    expect((await shown(h, cookie, other.id)).state).toBe("ready");
  });

  it("ends some day, too, when Jellyfin only has errors for it", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    h.jf.state.original.data = CLIP_BYTES;
    const d = await asked(h, cookie, STREAM);
    const look = vi.spyOn(h.jf.app, "fetch").mockImplementation(async () => new Response("no", { status: 500 }));
    await later(h, 2 * DAY);
    expect(downloads(h).get(USERS.ada.id, d.id)).toMatchObject({ state: "queued" });
    await later(h, DAY);
    expect(downloads(h).get(USERS.ada.id, d.id)).toMatchObject({ state: "failed", error: "source", detail: null });
    look.mockRestore();
  });

  it("removed while the server looks, it stays away", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    h.jf.state.original.data = CLIP_BYTES;
    const d = await asked(h, cookie, STREAM);
    h.jf.state.source = {};
    h.advance(MINUTE);
    downloads(h).tick();
    expect((await remove(h, cookie, d.id)).status).toBe(200);
    await downloads(h).idle();
    expect(await listed(h, cookie)).toEqual([]);
    expect(files(h)).toEqual([]);
  });

  it("finds the version again when it has a new id", async () => {
    const h = harness();
    const cookie = await h.login();
    const name = (mark: string) => `🚀 FHD\n🎬 Quiet Harbor (2003)\n📦 5 GB\n${mark} 🔍Some add-on`;
    h.jf.state.source = { ...CLIP, Name: name("❌ Not Ready") };
    h.jf.state.original.data = CLIP_BYTES;
    const d = await asked(h, cookie, STREAM);
    const Id = hex(0xe7b);
    h.jf.state.versions = [{ Id, Name: name("⚡Ready"), MediaStreams: [] }];
    h.jf.state.source = { Id, Name: name("⚡Ready") };
    await later(h, MINUTE);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "ready", mediaSourceId: Id });
  });

  it("asks less and less often, never two within two minutes, and gives up after two days", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    h.jf.state.original.data = CLIP_BYTES;
    const d = await asked(h, cookie, STREAM);
    await asked(h, cookie, { ...STREAM, maxBitrate: 2_000_000 });
    const before = looks(h);
    const at: number[] = [];
    for (let m = 1; m <= 120; m++) {
      const n = looks(h);
      await later(h, MINUTE);
      if (looks(h) > n) at.push(m);
      expect(looks(h) - n).toBeLessThanOrEqual(1);
    }
    expect(at.slice(0, 3)).toEqual([1, 3, 5]);
    for (const [i, m] of at.entries()) if (i) expect(m - (at[i - 1] as number)).toBeGreaterThanOrEqual(2);
    // two of them, each every 30 minutes in the end
    expect(looks(h) - before).toBeLessThan(18);
    await h.get("/api/downloads", cookie);
    await later(h, 2 * DAY);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "failed", error: "source", detail: "given-up" });
    expect(files(h)).toEqual([]);
  }, 30_000);

  it("goes on waiting after a restart, once its user is back", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    h.jf.state.original.data = CLIP_BYTES;
    const d = await asked(h, cookie, STREAM);
    await h.restart();
    const n = looks(h);
    await later(h, 10 * MINUTE);
    expect(looks(h)).toBe(n);
    h.jf.state.source = {};
    // the cookie is still good
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", waiting: "retry", detail: "not-ready" });
    await later(h, 0);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "ready" });
  });

  it("waits as an original that has far too few bytes for the film Jellyfin saw there", async () => {
    const h = harness();
    const cookie = await h.login();
    const original = { ...STREAM, maxBitrate: null };
    // 90 minutes at 8 Mbit/s, says Jellyfin; behind the address are 100 bytes
    h.jf.state.source = { RunTimeTicks: 90 * TICKS, Bitrate: 8_000_000 };
    const d = await asked(h, cookie, original);
    expect(d).toMatchObject({ state: "queued", detail: "not-ready" });
    await remove(h, cookie, d.id);
    // no bitrate, nothing to reckon with
    h.jf.state.source.Bitrate = null;
    expect(await asked(h, cookie, original)).toMatchObject({ state: "ready" });
  });

  it("waits when it turns into a clip in the queue, or only the finished file shows it, and leaves nothing", async () => {
    const h = harness();
    const cookie = await h.login();
    // Jellyfin still has the old length, but its encoder comes to the end after half a minute
    h.jf.state.seconds = 30;
    const d = await asked(h, cookie, STREAM);
    await downloads(h).idle();
    expect(await shown(h, cookie, d.id)).toMatchObject({
      state: "queued",
      waiting: "retry",
      detail: "not-ready",
      url: null,
    });
    expect(files(h)).toEqual([]);
    expect(h.jf.state.encoders.size).toBe(0);
    expect((await load(h, cookie, d.id)).status).toBe(404);
    h.jf.state.seconds = 5400;
    h.jf.state.source = CLIP;
    h.jf.state.original.data = CLIP_BYTES;
    await later(h, MINUTE);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", detail: "not-ready" });
    h.jf.state.source = {};
    await later(h, 3 * MINUTE);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "ready", error: null, detail: null });
  });

  it("a title that is gone meanwhile ends it", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    h.jf.state.original.data = CLIP_BYTES;
    const d = await asked(h, cookie, STREAM);
    h.jf.state.hidden.add(`ada:${IDS.streamFilm}`);
    await later(h, MINUTE);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "failed", error: "gone" });
  });

  it("a short file of the user's own is what they made it", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = CLIP;
    expect(await asked(h, cookie)).toMatchObject({ state: "converting", error: null });
  });

  it("another cut, or a length nobody knows, is no reason to refuse", async () => {
    for (const minutes of [70, 44, null]) {
      const h = harness();
      const cookie = await h.login();
      h.jf.state.source.RunTimeTicks = minutes && minutes * TICKS;
      h.jf.state.seconds = (minutes ?? 90) * 60;
      const d = await asked(h, cookie, STREAM);
      await downloads(h).idle();
      expect(await shown(h, cookie, d.id), `${minutes}`).toMatchObject({ state: "ready", error: null });
    }
  });

  it("a title without a length refuses nothing, and an episode nothing that may be a short cartoon", async () => {
    const h = harness();
    const cookie = await h.login();
    const source = (n: number, minutes: number) => ({
      ...{ Id: hex(n), Protocol: "Http", Container: "mkv", RunTimeTicks: minutes * TICKS },
      MediaStreams: [{ Type: "Video", Index: 0, Codec: "h264", Width: 1920, Height: 1080 }],
    });
    const remote = { LocationType: "Remote" };
    h.jf.state.catalogue = [
      { Id: hex(0x9b1), Type: "Movie", Name: "Short", ...remote, MediaSources: [source(0x9b2, 0.5)] },
      { Id: hex(0x9b3), Type: "Episode", RunTimeTicks: 22 * TICKS, ...remote, MediaSources: [source(0x9b4, 7)] },
      { Id: hex(0x9b5), Type: "Episode", RunTimeTicks: 22 * TICKS, ...remote, MediaSources: [source(0x9b6, 0.5)] },
    ];
    const waits = async (n: number) =>
      DownloadOptionsSchema.parse(await (await h.get(`/api/items/${hex(n)}/downloads`, cookie)).json()).pending ===
      true;
    expect([await waits(0x9b1), await waits(0x9b3), await waits(0x9b5)]).toEqual([false, false, true]);
  });

  it("without a version named takes one that is no clip", async () => {
    const h = harness();
    const cookie = await h.login();
    const id = hex(0x9c1);
    const file = (n: number, minutes: number) => ({
      ...{ Id: hex(n), Name: `Tide ${n}`, Protocol: "File", Container: "mkv", RunTimeTicks: minutes * TICKS },
      MediaStreams: [{ Type: "Video", Index: 0, Codec: "h264", Width: 1920, Height: 1080 }],
    });
    h.jf.state.catalogue = [
      {
        ...{ Id: id, Type: "Movie", Name: "Tide", LocationType: "FileSystem", RunTimeTicks: 90 * TICKS },
        MediaSources: [file(0x9c2, 0.5), file(0x9c3, 88)],
      },
    ];
    const res = await h.get(`/api/items/${id}/downloads`, cookie);
    expect(DownloadOptionsSchema.parse(await res.json()).mediaSourceId).toBe(hex(0x9c3));
  });

  it("reads a list from before a download could wait for the service", async () => {
    const h = harness();
    const cookie = await h.login();
    // breaks off, but is no clip
    h.jf.state.seconds = 3000;
    const d = await asked(h, cookie, STREAM);
    await downloads(h).idle();
    const path = join(h.dir, "downloads", "downloads.json");
    const list = JSON.parse(readFileSync(path, "utf8"));
    for (const e of list.downloads) for (const k of ["detail", "sourceName", "fetching"]) delete e[k];
    writeFileSync(path, JSON.stringify(list));
    await h.restart();
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "failed", detail: null });
  });
});

describe("converting", () => {
  it("makes one MP4 of all pieces, and stops the encoder", async () => {
    const h = harness();
    const cookie = await h.login();
    const d = await asked(h, cookie, { ...SMALL, audioIndex: 2 });
    expect(["queued", "converting"]).toContain(d.state);
    expect(d.url).toBeNull();
    await downloads(h).idle();
    const ready = await shown(h, cookie, d.id);
    expect(ready).toMatchObject({
      state: "ready",
      progress: 1,
      exact: true,
      height: 480,
      fileName: "Invented Film (2001) 480p.mp4",
      contentType: "video/mp4",
      url: `/api/downloads/${d.id}/file`,
      audio: { language: "en" },
    });
    const res = await load(h, cookie, d.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment");
    const film = Buffer.from(await res.arrayBuffer());
    expect(film.length).toBe(ready.bytes);
    expect(readMp4(film)).toMatchObject({ picture: WHOLE, sound: "A0.0;A1.0;A2.0;A3.0;A4.0;", seconds: 5400 });
    expect(conversions(h)).toHaveLength(1);
    expect(conversions(h)[0]).toMatchObject({ AudioStreamIndex: 2, MaxStreamingBitrate: 1_000_000 });
    expect(h.jf.state.encoders.size).toBe(0);
    // the token is in no address, and the conversion is not taken for something the user plays
    // (five pieces, and what tells how they are encoded: with the first and after the last)
    const pieces = h.jf.calls.filter((c) => c.path.includes("/hls1/"));
    expect(pieces).toHaveLength(7);
    for (const p of pieces) {
      expect(p.query.get("ApiKey")).toBeNull();
      expect(p.query.get("DeviceId")).toBe(`loge-download-${d.id}`);
    }
  });

  it("asking for the same again gives the one that is there", async () => {
    const h = harness();
    const cookie = await h.login();
    const a = await asked(h, cookie);
    await downloads(h).idle();
    expect((await asked(h, cookie)).id).toBe(a.id);
    expect((await asked(h, cookie, { ...SMALL, audioIndex: 2 })).id).not.toBe(a.id);
    expect(await listed(h, cookie)).toHaveLength(2);
  });

  it("a text subtitle is a file of its own or part of the picture, an image always the latter", async () => {
    const h = harness();
    const cookie = await h.login();
    const own = await asked(h, cookie, { ...SMALL, subtitleIndex: 3 });
    const burnt = await asked(h, cookie, { ...SMALL, subtitleIndex: 3, burnIn: true });
    const image = await asked(h, cookie, { ...SMALL, subtitleIndex: 4 });
    await downloads(h).idle();
    expect(own).toMatchObject({ burnedIn: false, subtitleUrl: null });
    const { subtitleUrl } = await shown(h, cookie, own.id);
    expect(subtitleUrl).toBe(`/api/downloads/${own.id}/subtitle.vtt`);
    // it was taken along: the source may be gone by the time it is loaded
    expect(h.jf.calls.filter((c) => c.path.includes("/Subtitles/"))).toHaveLength(1);
    expect(files(h)).toContain(`${own.id}.vtt`);
    expect(burnt).toMatchObject({ burnedIn: true, subtitleUrl: null });
    expect(image).toMatchObject({ burnedIn: true, subtitleUrl: null });
    expect(conversions(h).map((b) => b.SubtitleStreamIndex)).toEqual([-1, 3, 4]);
    const vtt = await h.get(subtitleUrl ?? "", cookie);
    expect(h.jf.calls.filter((c) => c.path.includes("/Subtitles/"))).toHaveLength(1);
    expect([vtt.status, await vtt.text()]).toEqual([200, expect.stringContaining("WEBVTT")]);
    expect((await h.get(`/api/downloads/${burnt.id}/subtitle.vtt`, cookie)).status).toBe(404);
    await remove(h, cookie, own.id);
    expect(files(h).filter((f) => f.startsWith(own.id))).toEqual([]);
  });

  it("a subtitle that cannot be had does not cost the film", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.noSubtitles = true;
    const d = await asked(h, cookie, { ...SMALL, subtitleIndex: 3 });
    await downloads(h).idle();
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", waiting: "retry", progress: 1 });
    for (let i = 0; i < 2; i++) {
      h.advance(2 * MINUTE);
      downloads(h).tick();
      await downloads(h).idle();
    }
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "ready", subtitleUrl: null });
    expect(h.jf.state.given).toEqual([0, 1, 2, 3, 4]);
  });

  it("one at a time, whoever asks, in the order they came", async () => {
    const h = harness();
    const [ada, ben] = [await h.login("ada"), await h.login("ben")];
    const hold = holdAt(h, 2);
    const first = await asked(h, ada);
    const second = await asked(h, ben);
    await hold.there;
    expect(await shown(h, ada, first.id)).toMatchObject({ state: "converting", progress: 0.4 });
    expect(await shown(h, ben, second.id)).toMatchObject({ state: "queued", waiting: "queue" });
    hold.go();
    await downloads(h).idle();
    expect((await shown(h, ben, second.id)).state).toBe("ready");
    expect(h.jf.state.mostEncoders).toBe(1);
  });

  it("only so many of one user wait", async () => {
    const h = harness({ downloads: { maxBytes: 1e12 } });
    const cookie = await h.login();
    const hold = holdAt(h, 0);
    const { id, ...d } = await asked(h, cookie);
    const one = downloads(h).get(USERS.ada.id, id);
    if (!one) throw new Error("gone");
    for (let i = 1; i < MAX_WAITING; i++)
      await downloads(h).add(
        USERS.ada.id,
        { ...one, item: { ...d.item, id: hex(0x900 + i) }, missing: null },
        "a phone",
      );
    const more = await ask(h, cookie, { ...SMALL, audioIndex: 2 });
    expect(await refusal(more)).toMatchObject({ status: 429, error: "queue-full" });
    expect(await listed(h, cookie)).toHaveLength(MAX_WAITING);
    // somebody else still may, and an original does not wait
    expect((await ask(h, await h.login("ben"))).status).toBe(200);
    expect((await ask(h, cookie, ORIGINAL)).status).toBe(200);
    for (const e of await listed(h, cookie)) await remove(h, cookie, e.id);
    hold.go();
    await downloads(h).close();
  });
});

describe("breaks", () => {
  it("goes on after the last piece it has when the source breaks off", async () => {
    const h = harness();
    const cookie = await h.login();
    let refuse = true;
    h.jf.state.onPiece = (n) => (n === 3 && refuse ? 500 : undefined);
    const d = await asked(h, cookie);
    await downloads(h).idle();
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", waiting: "retry", progress: 0.6 });
    expect(h.jf.state.encoders.size).toBe(0);
    refuse = false;
    h.advance(MINUTE);
    downloads(h).tick();
    await downloads(h).idle();
    expect((await shown(h, cookie, d.id)).state).toBe("ready");
    expect(h.jf.state.given).toEqual([0, 1, 2, 3, 4]);
    expect(readMp4(Buffer.from(await (await load(h, cookie, d.id)).arrayBuffer())).picture).toBe(WHOLE);
  });

  it("starts over when the encoder makes something else than before", async () => {
    const h = harness();
    const cookie = await h.login();
    let refuse = true;
    h.jf.state.onPiece = (n) => (n === 3 && refuse ? 500 : undefined);
    const d = await asked(h, cookie);
    await downloads(h).idle();
    refuse = false;
    h.jf.state.encoding = "two";
    for (let i = 0; i < 2; i++) {
      h.advance(MINUTE);
      downloads(h).tick();
      await downloads(h).idle();
    }
    expect((await shown(h, cookie, d.id)).state).toBe("ready");
    expect(h.jf.state.given.slice(-5)).toEqual([0, 1, 2, 3, 4]);
    expect(readMp4(Buffer.from(await (await load(h, cookie, d.id)).arrayBuffer())).picture).toBe(WHOLE);
  });

  it("notices an encoder that Jellyfin started anew by itself and that makes something else", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.onPiece = (n) => {
      if (n === 3) h.jf.state.encoding = "two";
      return undefined;
    };
    const d = await asked(h, cookie);
    await downloads(h).idle();
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", waiting: "retry", progress: 0 });
    h.jf.state.onPiece = null;
    h.advance(MINUTE);
    downloads(h).tick();
    await downloads(h).idle();
    expect(readMp4(Buffer.from(await (await load(h, cookie, d.id)).arrayBuffer())).picture).toBe(WHOLE);
  });

  it("is not ready before its file has its name", async () => {
    const h = harness();
    const cookie = await h.login();
    const hold = holdAt(h, 4);
    const d = await asked(h, cookie);
    await hold.there;
    const target = join(h.dir, "downloads", `${d.id}.mp4`);
    // a folder with something in it is in the way: the rename fails
    mkdirSync(join(target, "x"), { recursive: true });
    hold.go();
    await downloads(h).idle();
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", waiting: "retry", url: null, exact: false });
    expect((await load(h, cookie, d.id)).status).toBe(404);
    rmSync(target, { recursive: true });
    h.advance(MINUTE);
    downloads(h).tick();
    await downloads(h).idle();
    expect((await shown(h, cookie, d.id)).state).toBe("ready");
    expect(h.jf.state.given).toEqual([0, 1, 2, 3, 4]);
    // the system's own message names the file with its whole path
    expect(h.log.lines.join("\n")).toContain("rename");
    expect(h.log.lines.join("\n")).not.toContain(h.dir);
  });

  it("ends with the last piece there is when the list promised one more", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.pieces = 20;
    h.jf.state.onPiece = (n) => (n === 19 ? 404 : undefined);
    const d = await asked(h, cookie);
    await downloads(h).idle();
    // it may as well be the source that broke off
    expect((await shown(h, cookie, d.id)).waiting).toBe("retry");
    for (let i = 0; i < 2; i++) {
      h.advance(2 * MINUTE);
      downloads(h).tick();
      await downloads(h).idle();
    }
    expect((await shown(h, cookie, d.id)).state).toBe("ready");
    const film = readMp4(Buffer.from(await (await load(h, cookie, d.id)).arrayBuffer()));
    expect(film.sound.split(";")).toHaveLength(20);
  });

  it("does not take a source that broke off near its end for the end", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.pieces = 20;
    let broken = false;
    h.jf.state.onPiece = (n) => {
      broken ||= n === 19;
      return broken ? 500 : undefined;
    };
    const d = await asked(h, cookie);
    await downloads(h).idle();
    for (let i = 0; i < 4; i++) {
      h.advance(6 * MINUTE);
      downloads(h).tick();
      await downloads(h).idle();
    }
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", waiting: "retry", progress: 0.95 });
    broken = false;
    h.jf.state.onPiece = null;
    h.advance(6 * MINUTE);
    downloads(h).tick();
    await downloads(h).idle();
    const film = readMp4(Buffer.from(await (await load(h, cookie, d.id)).arrayBuffer()));
    expect(film.sound.split(";")).toHaveLength(21);
  });

  it("keeps no piece of which it is not known what it belongs to", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.onPiece = (n) => {
      if (n === 4) Object.assign(h.jf.state, { encoding: "two", noInit: true });
      return undefined;
    };
    const d = await asked(h, cookie);
    await downloads(h).idle();
    // every piece came, but the last ones may be of another kind
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", waiting: "retry", progress: 0 });
    h.jf.state.onPiece = null;
    h.jf.state.noInit = false;
    for (let i = 0; i < 2; i++) {
      h.jf.state.given.length = 0;
      h.advance(MINUTE);
      downloads(h).tick();
      await downloads(h).idle();
    }
    // the first of these found that the encoder makes something else now
    expect(h.jf.state.given).toEqual([0, 1, 2, 3, 4]);
    expect((await shown(h, cookie, d.id)).state).toBe("ready");
  });

  it("gives up after a while, but not because Jellyfin is away", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.onPiece = () => 500;
    const d = await asked(h, cookie);
    await downloads(h).idle();
    const again = async (times: number) => {
      for (let i = 0; i < times; i++) {
        h.advance(6 * MINUTE);
        downloads(h).tick();
        await downloads(h).idle();
      }
    };
    h.jf.setDown(true);
    await again(20);
    h.jf.setDown(false);
    expect((await shown(h, cookie, d.id)).state).toBe("queued");
    await again(8);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "failed", error: "source", url: null });
    expect(files(h)).toEqual([]);
    // and asked for again it gets a new chance
    h.jf.state.onPiece = null;
    const e = await asked(h, cookie);
    await downloads(h).idle();
    expect((await shown(h, cookie, e.id)).state).toBe("ready");
    expect(await listed(h, cookie)).toHaveLength(1);
  });

  it("a restart keeps what is there, and waits for the user", async () => {
    const h = harness();
    const cookie = await h.login();
    const done = await asked(h, cookie, { ...SMALL, audioIndex: 2 });
    await downloads(h).idle();
    const hold = holdAt(h, 3);
    const d = await asked(h, cookie);
    await hold.there;
    await h.restart();
    hold.go();
    await new Promise((r) => setTimeout(r, 5));
    h.jf.state.given.length = 0;
    expect(h.jf.state.encoders.size).toBe(0);
    // nobody's Jellyfin token is on the disk
    const onDisk = readFileSync(join(h.dir, "downloads", "downloads.json"), "utf8");
    for (const t of h.jf.tokens.keys()) expect(onDisk).not.toContain(t);
    downloads(h).tick();
    await downloads(h).idle();
    expect(downloads(h).shown(downloads(h).get(USERS.ada.id, d.id) as never)).toMatchObject({
      state: "queued",
      waiting: "sign-in",
      progress: 0.6,
    });
    expect((await load(h, cookie, done.id)).status).toBe(200);
    expect(await listed(h, cookie)).toHaveLength(2);
    await downloads(h).idle();
    expect((await shown(h, cookie, d.id)).state).toBe("ready");
    expect(h.jf.state.given).toEqual([3, 4]);
    expect(readMp4(Buffer.from(await (await load(h, cookie, d.id)).arrayBuffer())).picture).toBe(WHOLE);
  });

  it("is there after a restart that came between its name and the note of it, and is not made again", async () => {
    const h = harness();
    const cookie = await h.login();
    const hold = holdAt(h, 4);
    const d = await asked(h, cookie);
    await hold.there;
    const list = join(h.dir, "downloads", "downloads.json");
    const before = readFileSync(list, "utf8");
    expect(before).toContain('"queued"');
    hold.go();
    await downloads(h).idle();
    writeFileSync(list, before);
    h.jf.state.given.length = 0;
    await h.restart();
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "ready", exact: true });
    await downloads(h).idle();
    expect(h.jf.state.given).toEqual([]);
    expect(files(h)).toEqual([`${d.id}.mp4`]);
    expect(readMp4(Buffer.from(await (await load(h, cookie, d.id)).arrayBuffer())).picture).toBe(WHOLE);
  });

  it("called off in the middle, nothing is left of it", async () => {
    const h = harness();
    const cookie = await h.login();
    const hold = holdAt(h, 2);
    const d = await asked(h, cookie);
    await hold.there;
    expect(files(h)).toHaveLength(1);
    expect((await remove(h, cookie, d.id)).status).toBe(200);
    await downloads(h).idle();
    hold.go();
    expect(files(h)).toEqual([]);
    expect(h.jf.state.encoders.size).toBe(0);
    expect(await listed(h, cookie)).toEqual([]);
    expect((await h.get(`/api/downloads/${d.id}`, cookie)).status).toBe(404);
  });

  it("makes way for a film that Jellyfin converts, and goes on at the same piece", async () => {
    const h = harness();
    const [ada, ben] = [await h.login("ada"), await h.login("ben")];
    const hold = holdAt(h, 2);
    const d = await asked(h, ada);
    await hold.there;
    const profile = { Name: "test", MaxStreamingBitrate: 1, DirectPlayProfiles: [] };
    const res = await h.post(
      `/api/items/${IDS.streamFilm}/play`,
      { mediaSourceId: IDS.streamSource, subtitleIndex: -1, profile, maxBitrate: 8_000_000 },
      ben,
    );
    const play = (await res.json()) as { playSessionId: string; method: string };
    expect([res.status, play.method]).toEqual([200, "Transcode"]);
    await downloads(h).idle();
    hold.go();
    expect(h.jf.state.encoders.size).toBe(0);
    expect(await shown(h, ada, d.id)).toMatchObject({ state: "queued", waiting: "playback", progress: 0.4 });
    const report = (event: string) =>
      h.post(
        `/api/items/${IDS.streamFilm}/progress`,
        {
          event,
          mediaSourceId: IDS.streamSource,
          playSessionId: play.playSessionId,
          positionTicks: 1,
          isPaused: false,
          method: "Transcode",
          audioIndex: null,
          subtitleIndex: -1,
        },
        ben,
      );
    h.advance(PLAYING_MS - 1000);
    expect((await report("progress")).status).toBe(200);
    h.advance(PLAYING_MS - 1000);
    downloads(h).tick();
    expect((await shown(h, ada, d.id)).waiting).toBe("playback");
    await new Promise((r) => setTimeout(r, 5));
    h.jf.state.given.length = 0;
    await report("stop");
    await downloads(h).idle();
    expect((await shown(h, ada, d.id)).state).toBe("ready");
    expect(h.jf.state.given).toEqual([2, 3, 4]);
  });
});

describe("a stream that has a new id", () => {
  const NAME = "🚀 FHD\n🎬 Quiet Harbor (2003)\n📦 5 GB 🌱 12\n🏷️ GROUP\n⚡Ready 🔍Some add-on";
  const NEW = hex(0xe7c);
  const film = (over: Record<string, unknown> = {}) => ({
    Name: NAME,
    RunTimeTicks: 90 * TICKS,
    MediaStreams: [
      { Type: "Video", Index: 0, Codec: "h264", Width: 1920, Height: 1080 },
      { Type: "Audio", Index: 1, Codec: "eac3", Language: "eng", Channels: 6, IsDefault: true },
      { Type: "Subtitle", Index: 2, Codec: "subrip", Language: "eng", IsTextSubtitleStream: true },
    ],
    ...over,
  });
  /** The list was made anew: only `versions` are in it. */
  function renew(h: Harness, ...versions: Record<string, unknown>[]) {
    h.jf.state.versions = versions;
    h.jf.state.source = versions[0] ?? {};
  }
  async function again(h: Harness) {
    h.advance(MINUTE);
    downloads(h).tick();
    await downloads(h).idle();
  }
  /** One that has three of its five pieces when the source breaks off. */
  async function broken(h: Harness, cookie: string) {
    h.jf.state.source = film();
    h.jf.state.onPiece = (n) => (n === 3 ? 500 : undefined);
    const d = await asked(h, cookie, STREAM);
    await downloads(h).idle();
    expect(await shown(h, cookie, d.id)).toMatchObject({ waiting: "retry", progress: 0.6 });
    h.jf.state.onPiece = null;
    return d;
  }

  it("one that waits for its turn starts with the new one", async () => {
    const h = harness();
    const cookie = await h.login();
    const { there, go } = holdAt(h, 0);
    await asked(h, cookie);
    await there;
    h.jf.state.source = film();
    const d = await asked(h, cookie, { ...STREAM, subtitleIndex: 2 });
    expect(d.state).toBe("queued");
    // more seeders by now
    renew(h, film({ Id: NEW, Name: NAME.replace("🌱 12", "🌱 9") }));
    go();
    await downloads(h).idle();
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "ready", mediaSourceId: NEW });
    expect((await h.get(`/api/downloads/${d.id}/subtitle.vtt`, cookie)).status).toBe(200);
  });

  it("one that was interrupted goes on where it was", async () => {
    const h = harness();
    const cookie = await h.login();
    const d = await broken(h, cookie);
    renew(
      h,
      film({ Id: hex(0xe7d), Name: "🚀 FHD\n🎬 Quiet Harbor (2003)\n📦 5 GB\n🏷️ OTHER\n⚡Ready" }),
      film({ Id: NEW }),
    );
    h.jf.state.source = film({ Id: NEW });
    await again(h);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "ready", mediaSourceId: NEW });
    expect(h.jf.state.given).toEqual([0, 1, 2, 3, 4]);
    expect(readMp4(Buffer.from(await (await load(h, cookie, d.id)).arrayBuffer())).picture).toBe(WHOLE);
  });

  it("starts over when what was made before does not go with it", async () => {
    const h = harness();
    const cookie = await h.login();
    const d = await broken(h, cookie);
    renew(h, film({ Id: NEW }));
    h.jf.state.encoding = "two";
    await again(h);
    await again(h);
    expect((await shown(h, cookie, d.id)).state).toBe("ready");
    expect(h.jf.state.given.slice(-5)).toEqual([0, 1, 2, 3, 4]);
    expect(readMp4(Buffer.from(await (await load(h, cookie, d.id)).arrayBuffer())).picture).toBe(WHOLE);
  });

  it.each([
    ["not there", [film({ Id: NEW, Name: NAME.replace("GROUP", "OTHER") })]],
    ["there in another size", [film({ Id: NEW, Name: NAME.replace("5 GB", "5.1 GB") })]],
    ["there twice", [film({ Id: NEW }), film({ Id: hex(0xe7d) })]],
  ])("a version that is %s is not guessed: the download ends and says so", async (_, versions) => {
    const h = harness();
    const cookie = await h.login();
    const d = await broken(h, cookie);
    renew(h, ...versions);
    await again(h);
    // a search of the add-on may only have broken off
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", waiting: "retry", progress: 0.6 });
    for (let i = 0; i < 4; i++) await again(h);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "failed", error: "source", detail: "version-gone" });
    expect(files(h)).toEqual([]);
    expect(h.jf.state.given).toEqual([0, 1, 2]);
  });

  it.each([
    ["another length", film({ Id: NEW, RunTimeTicks: 97 * TICKS })],
    [
      "other tracks",
      film({
        Id: NEW,
        MediaStreams: [
          { Type: "Video", Index: 0, Codec: "h264" },
          { Type: "Audio", Index: 1, Codec: "eac3", Language: "ger" },
        ],
      }),
    ],
  ])("one by the same name with %s is another film", async (_, other) => {
    const h = harness();
    const cookie = await h.login();
    const d = await broken(h, cookie);
    renew(h, other);
    for (let i = 0; i < 4; i++) await again(h);
    expect(h.jf.state.given).toEqual([0, 1, 2]);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "failed", detail: "version-gone" });
    expect(files(h)).toEqual([]);
  });

  it("does not take other trouble for a version that is gone", async () => {
    const h = harness();
    const cookie = await h.login();
    const d = await broken(h, cookie);
    h.jf.state.onPiece = () => 500;
    for (let i = 0; i < 2; i++) await again(h);
    h.jf.state.onPiece = null;
    renew(h, film({ Id: NEW, Name: NAME.replace("GROUP", "OTHER") }));
    await again(h);
    renew(h, film({ Id: NEW }));
    for (let i = 0; i < 3; i++) await again(h);
    expect((await shown(h, cookie, d.id)).state).toBe("ready");
    expect(h.jf.state.given).toEqual([0, 1, 2, 3, 4]);
  });

  it("called off while it is looked for, it stays away", async () => {
    const h = harness();
    const cookie = await h.login();
    const d = await broken(h, cookie);
    renew(h, film({ Id: NEW }));
    let go = () => {};
    h.jf.state.hang = new Promise<void>((r) => {
      go = r;
    });
    h.advance(MINUTE);
    downloads(h).tick();
    expect((await remove(h, cookie, d.id)).status).toBe(200);
    go();
    await downloads(h).idle();
    expect(await listed(h, cookie)).toEqual([]);
    expect(files(h)).toEqual([]);
  });

  it("waits longer while the title has no versions at all, and goes on once they are back", async () => {
    const h = harness();
    const cookie = await h.login();
    const d = await broken(h, cookie);
    renew(h);
    for (let i = 0; i < 4; i++) await again(h);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", waiting: "retry", progress: 0.6 });
    renew(h, film({ Id: NEW }));
    for (let i = 0; i < 5; i++) await again(h);
    expect((await shown(h, cookie, d.id)).state).toBe("ready");
    expect(h.jf.state.given).toEqual([0, 1, 2, 3, 4]);
  });

  it("waits for the debrid service when that has thrown the film away as well", async () => {
    const h = harness();
    const cookie = await h.login();
    const d = await broken(h, cookie);
    renew(h, film({ ...CLIP, Id: NEW, Name: NAME.replace("⚡Ready", "❌ Not Ready") }));
    await again(h);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", waiting: "retry", detail: "not-ready" });
    expect(files(h)).toEqual([]);
  });

  it("keeps the subtitle when the id changes while the film is converted", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = film();
    const { there, go } = holdAt(h, 4);
    const d = await asked(h, cookie, { ...STREAM, subtitleIndex: 2 });
    await there;
    renew(h, film({ Id: NEW }));
    go();
    await downloads(h).idle();
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "ready", mediaSourceId: NEW });
    expect((await h.get(`/api/downloads/${d.id}/subtitle.vtt`, cookie)).status).toBe(200);
  });

  it("tries again while Jellyfin cannot look into the new one", async () => {
    const h = harness();
    const cookie = await h.login();
    const d = await broken(h, cookie);
    renew(h, film({ Id: NEW, MediaStreams: [] }));
    await again(h);
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "queued", waiting: "retry", progress: 0.6 });
    renew(h, film({ Id: NEW }));
    await again(h);
    expect((await shown(h, cookie, d.id)).state).toBe("ready");
  });

  it("an original goes on loading, with its subtitle", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.source = film();
    const d = await asked(h, cookie, { ...STREAM, maxBitrate: null, subtitleIndex: 2 });
    const etag = (await load(h, cookie, d.id)).headers.get("etag") ?? "";
    renew(h, film({ Id: NEW }));
    const rest = await load(h, cookie, d.id, { Range: "bytes=95-", "If-Range": etag });
    expect([rest.status, await rest.text()]).toEqual([206, "56789"]);
    expect((await shown(h, cookie, d.id)).mediaSourceId).toBe(NEW);
    renew(h, film({ Id: hex(0xe7d) }));
    expect((await h.get(`/api/downloads/${d.id}/subtitle.vtt`, cookie)).status).toBe(200);
    // several parts at a time
    renew(h, film({ Id: hex(0xe7e) }));
    const parts = await Promise.all(["0-9", "10-19", "95-"].map((r) => load(h, cookie, d.id, { Range: `bytes=${r}` })));
    expect(parts.map((r) => r.status)).toEqual([206, 206, 206]);
    // by the same name, but not the same length
    renew(h, film({ Id: hex(0xe7f) }));
    h.jf.state.original.data = "short";
    expect(await refusal(await load(h, cookie, d.id))).toMatchObject({ status: 422, error: "version-unavailable" });
    expect((await shown(h, cookie, d.id)).mediaSourceId).toBe(hex(0xe7e));
  });
});

describe("room", () => {
  const size = 688_500_000;

  it("says no before it starts when the limit or the disk is too small", async () => {
    let free = 1e12;
    const h = harness({ downloads: { maxBytes: size + 1000 } }, { free: () => free });
    const cookie = await h.login();
    expect(await refusal(await ask(h, cookie, { ...SMALL, maxBitrate: 2_000_000 }))).toMatchObject({
      status: 507,
      error: "no-space",
      detail: "limit",
    });
    free = DISK_FREE + size;
    expect(await refusal(await ask(h, cookie))).toMatchObject({ status: 507, detail: "disk" });
    expect(await listed(h, cookie)).toEqual([]);
    expect(conversions(h)).toEqual([]);
    // the original takes no room here
    expect((await ask(h, cookie, ORIGINAL)).status).toBe(200);
  });

  it("stops when the disk fills up meanwhile, and gives the room back", async () => {
    let free = 1e12;
    const h = harness({}, { free: () => free });
    const cookie = await h.login();
    h.jf.state.onPiece = (n) => {
      if (n === 2) free = DISK_FREE - 1;
      return undefined;
    };
    const d = await asked(h, cookie);
    await downloads(h).idle();
    expect(await shown(h, cookie, d.id)).toMatchObject({ state: "failed", error: "storage" });
    expect(files(h)).toEqual([]);
    expect(h.jf.state.encoders.size).toBe(0);
  });

  it("writes no piece that is too big for the disk or, bigger than thought, for the limit", async () => {
    let free = 1e12;
    const h = harness({}, { free: () => free });
    const cookie = await h.login();
    let then = () => {
      free = DISK_FREE + 100; // more than nothing, less than a piece
    };
    h.jf.state.onPiece = (n) => {
      if (n === 4) then();
      return undefined;
    };
    const a = await asked(h, cookie);
    await downloads(h).idle();
    expect(await shown(h, cookie, a.id)).toMatchObject({ state: "failed", error: "storage" });
    free = 1e12;
    then = () => {
      const [e] = downloads(h).list(USERS.ada.id);
      if (e) e.estimate = 1000;
      h.player.settings.save(testSettings({ downloads: { maxBytes: 1000 } }));
    };
    const b = await asked(h, cookie);
    await downloads(h).idle();
    expect(await shown(h, cookie, b.id)).toMatchObject({ state: "failed", error: "storage" });
    expect(files(h)).toEqual([]);
  });

  it("one that failed keeps no room", async () => {
    const h = harness({ downloads: { maxBytes: size + 1000 } });
    const cookie = await h.login();
    h.jf.state.onPiece = () => 500;
    const a = await asked(h, cookie);
    for (let i = 0; i < 9; i++) {
      await downloads(h).idle();
      h.advance(6 * MINUTE);
      downloads(h).tick();
    }
    expect((await shown(h, cookie, a.id)).state).toBe("failed");
    expect((await ask(h, cookie, { ...SMALL, audioIndex: 2 })).status).toBe(200);
  });

  it("what became old while nothing ran is gone at the start", async () => {
    const h = harness();
    const cookie = await h.login();
    const d = await asked(h, cookie);
    await downloads(h).idle();
    await downloads(h).close();
    h.advance(KEEP_MS + 1);
    await h.restart();
    expect(files(h)).toEqual([]);
    expect(downloads(h).get(USERS.ada.id, d.id)).toBeNull();
  });

  it("touches nothing in a folder without a list of its own", async () => {
    const h = harness();
    mkdirSync(join(h.dir, "downloads"), { recursive: true });
    writeFileSync(join(h.dir, "downloads", "holiday_video_01.mp4"), "mine");
    await h.restart();
    expect(files(h)).toEqual(["holiday_video_01.mp4"]);
  });

  it("what waits counts with its full size; what was loaded to its end goes for something new", async () => {
    const h = harness({ downloads: { maxBytes: size + 1000 } });
    const cookie = await h.login();
    const hold = holdAt(h, 1);
    const a = await asked(h, cookie);
    await hold.there;
    expect((await ask(h, cookie, { ...SMALL, audioIndex: 2 })).status).toBe(507);
    hold.go();
    await downloads(h).idle();
    // the finished file is far smaller than reckoned
    const settings = h.player.settings;
    settings.save(testSettings({ downloads: { maxBytes: size + 100 } }));
    expect((await ask(h, cookie, { ...SMALL, audioIndex: 2 })).status).toBe(507);
    expect(files(h)).toEqual([`${a.id}.mp4`]);
    // a look at the end of the file is not the whole file
    const bytes = (await shown(h, cookie, a.id)).bytes as number;
    await (await load(h, cookie, a.id, { Range: `bytes=${bytes - 10}-` })).arrayBuffer();
    expect((await ask(h, cookie, { ...SMALL, audioIndex: 2 })).status).toBe(507);
    await (await load(h, cookie, a.id)).arrayBuffer();
    const b = await asked(h, cookie, { ...SMALL, audioIndex: 2 });
    await downloads(h).idle();
    expect(files(h)).toEqual([`${b.id}.mp4`]);
  });

  it("cleans up by itself: loaded after a day, not loaded after three, never come back after a week", async () => {
    const h = harness();
    const [ada, ben] = [await h.login("ada"), await h.login("ben")];
    const loaded = await asked(h, ada);
    const not = await asked(h, ada, { ...SMALL, audioIndex: 2 });
    await downloads(h).idle();
    await (await load(h, ada, loaded.id)).arrayBuffer();
    expect((await shown(h, ada, loaded.id)).expiresAt).toBe(h.now() + KEEP_LOADED_MS);
    h.jf.state.onPiece = () => 500;
    const never = await asked(h, ben);
    await downloads(h).idle();
    await h.restart(); // ben does not come again
    h.advance(KEEP_LOADED_MS + 1);
    downloads(h).tick();
    expect(files(h).map((f) => f.slice(0, 16))).not.toContain(loaded.id);
    expect(files(h)).toContain(`${not.id}.mp4`);
    h.advance(KEEP_MS);
    downloads(h).tick();
    expect(files(h)).not.toContain(`${not.id}.mp4`);
    expect(downloads(h).get(USERS.ben.id, never.id)).not.toBeNull();
    h.advance(4 * DAY);
    downloads(h).tick();
    expect(downloads(h).get(USERS.ben.id, never.id)).toBeNull();
    expect(files(h)).toEqual([]);
  });
});

describe("loading the file", () => {
  async function ready(h: Harness, cookie: string) {
    const d = await asked(h, cookie);
    await downloads(h).idle();
    const whole = Buffer.from(await (await load(h, cookie, d.id)).arrayBuffer());
    return { d, whole };
  }

  it("goes on where the line broke", async () => {
    const h = harness();
    const cookie = await h.login();
    const { d, whole } = await ready(h, cookie);
    const first = await load(h, cookie, d.id);
    const etag = first.headers.get("etag") ?? "";
    expect(first.headers.get("accept-ranges")).toBe("bytes");
    expect(first.headers.get("content-length")).toBe(String(whole.length));
    // a browser that may not keep anything starts from the beginning
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    await first.body?.cancel();
    const rest = await load(h, cookie, d.id, { Range: "bytes=100-", "If-Range": etag });
    expect(rest.status).toBe(206);
    expect(rest.headers.get("content-range")).toBe(`bytes 100-${whole.length - 1}/${whole.length}`);
    expect(Buffer.concat([whole.subarray(0, 100), Buffer.from(await rest.arrayBuffer())]).equals(whole)).toBe(true);
    const other = await load(h, cookie, d.id, { Range: "bytes=100-", "If-Range": '"another"' });
    expect(other.status).toBe(200);
    await other.body?.cancel();
    const beyond = await load(h, cookie, d.id, { Range: `bytes=${whole.length}-` });
    expect([beyond.status, beyond.headers.get("content-range")]).toEqual([416, `bytes */${whole.length}`]);
    // and the same after a restart
    await h.restart();
    expect((await load(h, cookie, d.id, { Range: "bytes=5-9", "If-Range": etag })).status).toBe(206);
  });

  it("reads ranges as browsers write them", () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange("bytes=0-0", 100)).toEqual({ start: 0, end: 0 });
    expect(parseRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBe("none");
    for (const odd of ["bytes=-", "bytes=9-5", "bytes=0-1,5-6", "items=0-1", "bytes=a-b"])
      expect(parseRange(odd, 100), odd).toBeNull();
  });

  it("an original comes from Jellyfin, whole or in parts", async () => {
    const h = harness();
    const cookie = await h.login();
    const d = await asked(h, cookie, ORIGINAL);
    expect(d).toMatchObject({ state: "ready", bytes: 100, exact: true, fileName: "Invented Film (2001) 1080p.mkv" });
    const whole = await (await load(h, cookie, d.id)).text();
    expect(whole).toBe("0123456789".repeat(10));
    const rest = await load(h, cookie, d.id, { Range: "bytes=95-" });
    expect([rest.status, await rest.text()]).toEqual([206, "56789"]);
    expect(files(h)).toEqual([]);
    expect(conversions(h)).toEqual([]);
  });

  it("an original that is gone, or another one by now, is no empty film", async () => {
    const h = harness();
    const cookie = await h.login();
    const { original } = h.jf.state;
    original.date = "Wed, 01 Jan 2025 00:00:00 GMT";
    const d = await asked(h, cookie, ORIGINAL);
    const etag = (await load(h, cookie, d.id)).headers.get("etag") ?? "";
    const rest = { Range: "bytes=95-", "If-Range": etag };
    expect((await load(h, cookie, d.id, rest)).status).toBe(206);
    // as long as before, but another file: from the start
    Object.assign(original, { data: "abcdefghij".repeat(10), date: "Thu, 02 Jan 2025 00:00:00 GMT" });
    const other = await load(h, cookie, d.id, rest);
    expect([other.status, await other.text()]).toEqual([200, "abcdefghij".repeat(10)]);
    original.shift = -5;
    expect(await refusal(await load(h, cookie, d.id, { Range: "bytes=95-" }))).toMatchObject({
      error: "version-unavailable",
    });
    original.shift = 0;
    original.data = "short";
    const short = await load(h, cookie, d.id);
    expect(short.headers.get("content-disposition")).toBeNull();
    expect(await refusal(short)).toMatchObject({ error: "version-unavailable" });
    original.status = 404;
    expect((await load(h, cookie, d.id)).status).toBe(404);
  });

  it("loads nothing more once Jellyfin does not let the account load", async () => {
    const h = harness();
    const cookie = await h.login();
    const d = await asked(h, cookie, { ...SMALL, subtitleIndex: 3 });
    await downloads(h).idle();
    expect((await load(h, cookie, d.id)).status).toBe(200);
    h.jf.state.policy = { EnableContentDownloading: false };
    expect(await refusal(await load(h, cookie, d.id))).toMatchObject({ status: 403, detail: "downloads" });
    expect((await h.get(`/api/downloads/${d.id}/subtitle.vtt`, cookie)).status).toBe(403);
  });

  it("belongs to one user, and only as long as the title does", async () => {
    const h = harness();
    const [ada, ben] = [await h.login("ada"), await h.login("ben")];
    const { d } = await ready(h, ada);
    expect(await listed(h, ben)).toEqual([]);
    expect((await h.get(`/api/downloads/${d.id}`, ben)).status).toBe(404);
    expect((await load(h, ben, d.id)).status).toBe(404);
    expect((await remove(h, ben, d.id)).status).toBe(404);
    expect((await load(h, "", d.id)).status).toBe(401);
    h.jf.state.hidden.add(`ada:${IDS.film}`);
    h.advance(DAY / 2);
    expect((await load(h, ada, d.id)).status).toBe(404);
  });
});

const sign = async (h: Harness, device = "Dora's phone") => {
  const res = await h.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client: "app", device, username: "ada", password: USERS.ada.password }),
  });
  return ((await res.json()) as { token: string }).token;
};
const call = (h: Harness, token: string, path: string, method = "GET", body?: unknown) =>
  h.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
  });
const get = async (h: Harness, token: string, id: string) =>
  (await (await call(h, token, `/api/downloads/${id}`)).json()) as Download;

/** The same person on two devices, with Loge's app on both. */
async function twoDevices(h: Harness) {
  const [phone, tablet] = [await sign(h), await sign(h, "Tablet")];
  const want = async (token: string, body: DownloadRequest = SMALL) => {
    const res = await call(h, token, "/api/downloads", "POST", body);
    if (res.status !== 200) throw new Error(`refused: ${res.status} ${await res.text()}`);
    return DownloadSchema.parse(await res.json());
  };
  const off = async (token: string, id: string) => (await call(h, token, `/api/downloads/${id}`, "DELETE")).status;
  const status = async (token: string, id: string) => (await call(h, token, `/api/downloads/${id}`)).status;
  const ids = async (token: string) =>
    DownloadsSchema.parse(await (await call(h, token, "/api/downloads")).json()).downloads.map((d) => d.id);
  const loads = async (token: string, id: string, range?: string) => {
    const { url } = await get(h, token, id);
    const res = await h.request(url ?? "", range ? { headers: { Range: range } } : {});
    return (await res.arrayBuffer()).byteLength;
  };
  return { phone, tablet, want, off, status, ids, loads };
}

describe("for several devices of one person", () => {
  it("called off on one while it is converted, it goes on for the other without starting over", async () => {
    const h = harness();
    const { phone, tablet, want, off, status, ids } = await twoDevices(h);
    const hold = holdAt(h, 2);
    const d = await want(phone);
    expect(d.devices).toBe(1);
    await hold.there;
    expect(await want(tablet)).toMatchObject({ id: d.id, state: "converting", devices: 2 });
    expect(await off(phone, d.id)).toBe(200);
    // for the phone it is gone, also when it says so twice
    expect([await status(phone, d.id), await off(phone, d.id), await ids(phone)]).toEqual([404, 404, []]);
    expect(await get(h, tablet, d.id)).toMatchObject({ state: "converting", devices: 1 });
    hold.go();
    await downloads(h).idle();
    expect((await get(h, tablet, d.id)).state).toBe("ready");
    expect(conversions(h)).toHaveLength(1);
    // it can change its mind
    expect(await want(phone)).toMatchObject({ id: d.id, state: "ready", devices: 2 });
    expect(await ids(phone)).toEqual([d.id]);
  });

  it("ends the conversion once the last one has called it off", async () => {
    const h = harness();
    const { phone, tablet, want, off, ids } = await twoDevices(h);
    const hold = holdAt(h, 2);
    const d = await want(phone);
    await hold.there;
    await want(tablet);
    await off(phone, d.id);
    await off(tablet, d.id);
    hold.go();
    await downloads(h).idle();
    expect(await ids(tablet)).toEqual([]);
    expect(files(h)).toEqual([]);
    expect(h.jf.state.encoders.size).toBe(0);
  });

  it("done and deleted on one, the other still loads to the end; the last one frees the room", async () => {
    const h = harness();
    const { phone, tablet, want, off, loads } = await twoDevices(h);
    const d = await want(phone);
    await want(tablet);
    await downloads(h).idle();
    const bytes = (await get(h, phone, d.id)).bytes as number;
    expect(await loads(tablet, d.id, "bytes=0-99")).toBe(100);
    expect(await loads(phone, d.id)).toBe(bytes);
    expect(await off(phone, d.id)).toBe(200);
    expect(files(h)).toEqual([`${d.id}.mp4`]);
    // also over a restart
    await h.restart();
    expect(await loads(tablet, d.id, "bytes=100-")).toBe(bytes - 100);
    expect(files(h)).toEqual([`${d.id}.mp4`]);
    expect(await off(tablet, d.id)).toBe(200);
    expect(files(h)).toEqual([]);
  });

  it("a file is spare only when each of them has loaded it, however much one has", async () => {
    const h = harness({ downloads: { maxBytes: 688_600_000 } });
    const { phone, tablet, want, off, loads } = await twoDevices(h);
    const d = await want(phone);
    await want(tablet);
    await downloads(h).idle();
    h.player.settings.save(testSettings({ downloads: { maxBytes: 688_500_100 } }));
    const next = () => call(h, phone, "/api/downloads", "POST", { ...SMALL, audioIndex: 2 });
    await loads(phone, d.id);
    expect((await get(h, phone, d.id)).expiresAt).toBe(h.now() + KEEP_MS);
    expect((await next()).status).toBe(507);
    // half of it, and then called off: nobody is left who needs it
    await loads(tablet, d.id, "bytes=0-99");
    await off(tablet, d.id);
    expect(files(h)).toEqual([`${d.id}.mp4`]);
    expect((await get(h, phone, d.id)).expiresAt).toBe(h.now() + KEEP_LOADED_MS);
    expect((await next()).status).toBe(200);
    await downloads(h).idle();
    expect(files(h)).not.toContain(`${d.id}.mp4`);
  });

  it("makes room when the disk gets short meanwhile, with a file nobody needs, and only with that", async () => {
    for (const needed of [false, true]) {
      let short: string | null = null;
      const h = harness({}, { free: () => (short && files(h).includes(short) ? DISK_FREE - 1 : 1e12) });
      const { phone, tablet, want, loads } = await twoDevices(h);
      const a = await want(phone);
      if (needed) await want(tablet);
      await downloads(h).idle();
      await loads(phone, a.id);
      h.jf.state.onPiece = (n) => {
        if (n === 2) short = `${a.id}.mp4`;
        return undefined;
      };
      const b = await want(tablet, { ...SMALL, audioIndex: 2 });
      await downloads(h).idle();
      expect(await get(h, tablet, b.id)).toMatchObject(
        needed ? { state: "failed", error: "storage" } : { state: "ready" },
      );
      expect(files(h)).toEqual([`${needed ? a.id : b.id}.mp4`]);
    }
  });

  it("one that is signed out wants nothing any more, whoever signed it out", async () => {
    const h = harness();
    const { phone, tablet, want } = await twoDevices(h);
    const browser = await h.login();
    const both = await want(phone);
    await want(tablet);
    await asked(h, browser);
    const own = await want(phone, { ...SMALL, audioIndex: 2 });
    const web = await asked(h, browser, ORIGINAL);
    await downloads(h).idle();
    expect((await get(h, tablet, both.id)).devices).toBe(3);

    // from the list of devices
    const { devices } = (await (await call(h, tablet, "/api/auth/devices")).json()) as {
      devices: { id: string; current: boolean }[];
    };
    const id = devices.find((d) => !d.current)?.id;
    expect((await call(h, tablet, `/api/auth/devices/${id}`, "DELETE")).status).toBe(200);
    expect(files(h)).toEqual([`${both.id}.mp4`]);
    expect(downloads(h).get(USERS.ada.id, own.id)).toBeNull();

    // a browser, by itself
    expect((await h.post("/api/auth/logout", {}, browser)).status).toBe(200);
    expect(downloads(h).get(USERS.ada.id, web.id)).toBeNull();
    expect((await get(h, tablet, both.id)).devices).toBe(1);

    // Jellyfin no longer knows it
    h.jf.tokens.clear();
    h.advance(6 * MINUTE);
    expect((await call(h, tablet, "/api/downloads")).status).toBe(401);
    expect(files(h)).toEqual([]);
  });

  it("goes on with the other one's sign-in, at the same piece, when the first is signed out in the middle", async () => {
    for (const by of ["itself", "the list"]) {
      const h = harness();
      const { phone, tablet, want } = await twoDevices(h);
      const hold = holdAt(h, 3);
      const d = await want(phone);
      await hold.there;
      await want(tablet);
      const [id] = Object.keys(downloads(h).get(USERS.ada.id, d.id)?.devices ?? {});
      const out =
        by === "itself"
          ? call(h, phone, "/api/auth/logout", "POST")
          : call(h, tablet, `/api/auth/devices/${id}`, "DELETE");
      expect((await out).status).toBe(200);
      hold.go();
      await downloads(h).idle();
      // the encoder is stopped with the sign-in that ends, and no piece is made twice
      expect(h.jf.state.encoders.size).toBe(0);
      expect(h.log.lines.join("\n")).not.toContain("encoder-left");
      expect(conversions(h), by).toHaveLength(2);
      expect(h.jf.calls.filter((c) => /\/hls1\/.*\/[0-2]\.mp4/.test(c.path)).map((c) => c.path.at(-5))).toEqual([
        "0",
        "1",
        "2",
      ]);
      expect((await call(h, phone, "/api/downloads")).status).toBe(401);
      expect((await get(h, tablet, d.id)).devices).toBe(1);
      expect((await get(h, tablet, d.id)).state).toBe("ready");
      const film = await (await call(h, tablet, `/api/downloads/${d.id}/file`)).arrayBuffer();
      expect(readMp4(Buffer.from(film)).picture).toBe(WHOLE);
    }
  });

  it("the wait for the debrid service ends with the last one, too", async () => {
    const h = harness();
    const { phone, tablet, want, off, ids } = await twoDevices(h);
    h.jf.state.source = CLIP;
    h.jf.state.original.data = CLIP_BYTES;
    const d = await want(phone, STREAM);
    expect(await want(tablet, STREAM)).toMatchObject({ id: d.id, detail: "not-ready", devices: 2 });
    const looks = () => h.jf.calls.filter((c) => /\/stream\./.test(c.path)).length;
    const later = async () => {
      h.advance(5 * MINUTE);
      downloads(h).tick();
      await downloads(h).idle();
    };
    await off(phone, d.id);
    let before = looks();
    await later();
    expect(looks()).toBeGreaterThan(before);
    expect(await get(h, tablet, d.id)).toMatchObject({ state: "queued", detail: "not-ready", devices: 1 });
    await off(tablet, d.id);
    before = looks();
    await later();
    expect(looks()).toBe(before);
    expect(await ids(tablet)).toEqual([]);
  });

  it("a browser that takes one from the list wants it from then on, and one that does not only hides it", async () => {
    const h = harness();
    const { phone, want, off } = await twoDevices(h);
    const browser = await h.login();
    const [a, b] = [await want(phone), await want(phone, { ...SMALL, audioIndex: 2 })];
    await downloads(h).idle();
    expect((await listed(h, browser)).map((d) => d.id).sort()).toEqual([a.id, b.id].sort());
    await (await load(h, browser, a.id, { Range: "bytes=0-9" })).arrayBuffer();
    expect((await remove(h, browser, b.id)).status).toBe(200);
    expect((await listed(h, browser)).map((d) => d.id)).toEqual([a.id]);
    expect((await load(h, browser, b.id)).status).toBe(404);
    await off(phone, a.id);
    expect(files(h).sort()).toEqual([`${a.id}.mp4`, `${b.id}.mp4`].sort());
    expect((await load(h, browser, a.id)).status).toBe(200);
  });

  it("reads a list from before it knew the devices: the first to call one off speaks for all, as it was", async () => {
    const h = harness();
    const { phone, tablet, want, off, status } = await twoDevices(h);
    const [a, b] = [await want(phone), await want(phone, { ...SMALL, audioIndex: 2 })];
    await downloads(h).idle();
    const path = join(h.dir, "downloads", "downloads.json");
    const list = JSON.parse(readFileSync(path, "utf8"));
    // an older version still reads what is written now
    for (const e of list.downloads) expect(e).toMatchObject({ loaded: 0, loadedAt: null });
    for (const e of list.downloads) for (const k of ["devices", "off"]) delete e[k];
    writeFileSync(path, JSON.stringify(list));
    await h.restart();
    const old = await get(h, tablet, a.id);
    expect(old).toMatchObject({ state: "ready" });
    expect(old).not.toHaveProperty("devices");
    await off(phone, a.id);
    expect(await status(tablet, a.id)).toBe(404);
    // but not over one that has said since that it wants it
    await want(tablet, { ...SMALL, audioIndex: 2 });
    await off(phone, b.id);
    expect(await status(tablet, b.id)).toBe(200);
    expect(files(h)).toEqual([`${b.id}.mp4`]);
  });
});

describe("for an app", () => {
  it("gives an address that needs nothing else, for this file and this device", async () => {
    const h = harness();
    const [phone, tablet] = [await sign(h), await sign(h, "Tablet")];
    const a = (await (
      await call(h, phone, "/api/downloads", "POST", { ...SMALL, subtitleIndex: 3 })
    ).json()) as Download;
    const b = (await (await call(h, phone, "/api/downloads", "POST", { ...SMALL, audioIndex: 2 })).json()) as Download;
    await downloads(h).idle();
    const { url, subtitleUrl } = await get(h, phone, a.id);
    expect(url).toMatch(/^\/jf\/t\/[^/]+\/downloads\/[^/]+\/file$/);
    const res = await h.request(url ?? "", { headers: { Range: "bytes=0-9" } });
    expect([res.status, (await res.arrayBuffer()).byteLength]).toEqual([206, 10]);
    expect(await (await h.request(subtitleUrl ?? "")).text()).toContain("WEBVTT");
    // the ticket opens nothing else
    expect((await h.request((url ?? "").replace(a.id, b.id))).status).toBe(401);
    expect((await h.request((url ?? "").replace("/jf/t/", "/jf/t/x"))).status).toBe(401);
    // a long download outlives the tickets of films, and a restart of the server
    h.advance(DAY / 2);
    await h.restart();
    expect((await h.request(url ?? "")).status).toBe(401);
    expect((await get(h, phone, a.id)).url).toBe(url);
    expect((await h.request(url ?? "")).status).toBe(200);
    // the same person's other device has an address of its own
    const other = (await get(h, tablet, a.id)).url;
    expect(other).not.toBe(url);
    // which wants it, too, once it loads it
    await (await h.request(other ?? "", { headers: { Range: "bytes=0-9" } })).arrayBuffer();
    await call(h, phone, "/api/auth/logout", "POST");
    expect((await h.request(url ?? "")).status).toBe(401);
    expect((await h.request(other ?? "")).status).toBe(200);
    expect(h.log.lines.join("\n")).not.toContain((url ?? "").split("/")[3]);
  });

  it("reports later what was watched on the way, unless the title was played since", async () => {
    const h = harness();
    const token = await sign(h);
    const report = (at: number) =>
      call(h, token, `/api/items/${IDS.film}/progress`, "POST", {
        event: "stop",
        mediaSourceId: IDS.source,
        playSessionId: "watched-on-the-train",
        positionTicks: 1234,
        isPaused: false,
        method: "DirectPlay",
        audioIndex: null,
        subtitleIndex: -1,
        at,
      });
    const told = () => h.jf.calls.filter((c) => c.path === "/Sessions/Playing/Stopped").length;
    expect((await report(h.now())).status).toBe(200);
    expect(told()).toBe(1);
    h.jf.state.lastPlayed = new Date(h.now() + 1000).toISOString();
    expect((await report(h.now())).status).toBe(200);
    expect(told()).toBe(1);
  });
});

it("a file name every system takes", () => {
  const item = {
    id: "x",
    kind: "Movie" as const,
    name: 'What: a "Night"?',
    year: 2020,
    seriesName: null,
    season: null,
    episode: null,
    poster: null,
    runtimeTicks: null,
  };
  const name = (over: object, maxBitrate: number | null = 1) =>
    fileName({ item: { ...item, ...over }, height: 480, maxBitrate, ext: "mkv" });
  expect(name({})).toBe("What a Night (2020) 480p.mp4");
  expect(name({ name: "Harbor (2020)" }, null)).toBe("Harbor (2020) 480p.mkv");
  expect(name({ name: "Low Water", seriesName: "Tide Station", season: 1, episode: 2 })).toBe(
    "Tide Station S01E02 Low Water 480p.mp4",
  );
  expect(name({ name: "../..", year: null })).toBe("Film 480p.mp4");
});
