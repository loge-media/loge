// What the player does when a film or an episode is over (2026-12-27), in Chromium and in WebKit. The film is made up (no
// codecs needed): a <video> that only keeps the time.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, chromium, type Page, webkit } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPlayer, DEFAULT_DIST } from "../src/player/server.ts";
import { closeBrowser } from "./close-browser.ts";
import { fakeJellyfin, hex, IDS, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

const jf = fakeJellyfin();
const dataDir = mkdtempSync(join(tmpdir(), "loge-player-ending-"));
const player = createPlayer({
  dataDir,
  token: TOKEN,
  dist: DEFAULT_DIST,
  fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    if (new URL(req.url).host === "jellyfin.test") return jf.app.fetch(req);
    throw new TypeError("fetch failed");
  }) as typeof fetch,
  failureDelayMs: 0,
  logSink: () => undefined,
});

const MINUTES_40 = 24_000_000_000;
/** An episode of the invented series, with a file of its own. */
const episode = (n: number, season: number, number: number, Name: string) => ({
  Id: hex(0x9e00 + n),
  Name,
  Type: "Episode",
  SeriesId: IDS.series,
  SeriesName: "Invented Series",
  ParentIndexNumber: season,
  IndexNumber: number,
  LocationType: "FileSystem",
  RunTimeTicks: MINUTES_40,
  MediaSources: [
    {
      Id: hex(0x9f00 + n),
      Name: `${Name} 1080p`,
      Protocol: "File",
      Container: "mp4",
      RunTimeTicks: MINUTES_40,
      SupportsDirectPlay: true,
      SupportsDirectStream: true,
      MediaStreams: [
        { Type: "Video", Index: 0, Codec: "h264", Width: 1920, Height: 1080, VideoRangeType: "SDR" },
        { Type: "Audio", Index: 1, Codec: "aac", Language: "eng", Channels: 2, IsDefault: true },
      ],
    },
  ],
});
const LAST_OF_ONE = episode(2, 1, 2, "The Harbour");
const FIRST_OF_TWO = episode(3, 2, 1, "A New Tide");

let server: ReturnType<typeof serve>;
let base = "";

beforeAll(async () => {
  jf.state.library = [LAST_OF_ONE, FIRST_OF_TWO];
  const res = await player.internal.request("http://127.0.0.1:8091/internal/config", {
    method: "PUT",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(testSettings()),
  });
  expect(res.status).toBe(200);
  server = serve({ fetch: player.app.fetch, port: 0, hostname: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(() => {
  server?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** `film.to(t)` lets it run on from there, `film.end()` ends it, `film.hang(t)` leaves it waiting at `t`. */
const FILM = `(() => {
  const say = (...types) => { const el = document.querySelector("video"); if (el) for (const t of types) el.dispatchEvent(new Event(t)); };
  const film = (window.film = {
    paused: true, time: 0, length: 5400, hangs: false, src: "",
    to(t) { film.time = t; say("timeupdate"); },
    end() { film.time = film.length; film.paused = true; say("timeupdate", "pause", "ended"); },
    hang(t) { film.to(t); film.hangs = true; say("waiting"); },
  });
  const own = (name, d) => Object.defineProperty(HTMLMediaElement.prototype, name, { configurable: true, ...d });
  own("src", { get: () => film.src, set(v) {
    Object.assign(film, { src: v, time: 0, paused: true, hangs: false });
    setTimeout(() => say("loadedmetadata", "durationchange"), 20);
  } });
  own("load", { value() {} });
  own("duration", { get: () => film.length });
  own("readyState", { get: () => (film.src ? 4 : 0) });
  own("paused", { get: () => film.paused });
  own("currentTime", { get: () => film.time, set(t) { film.time = t; setTimeout(() => say("seeked", "timeupdate"), 5); } });
  own("play", { value() { film.paused = false; say("play", "playing"); return Promise.resolve(); } });
  own("pause", { value() { if (!film.paused) { film.paused = true; say("pause"); } } });
  setInterval(() => {
    if (film.paused || film.hangs) return;
    film.time += 0.25;
    say("timeupdate");
  }, 250);
})()`;

/** With SHOTS set to a folder: a picture for the pull request. */
async function shot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

for (const engine of [chromium, webkit]) {
  // WebKit needs libraries that not every Linux has. CI installs them, so there a missing one is a failure.
  const browser: Browser | null = await engine.launch().catch((e: unknown) => {
    if (engine === chromium || process.env.CI) throw e;
    return null;
  });

  describe.skipIf(!browser)(`the end of a film in ${engine.name()}`, () => {
    afterEach(async () => {
      await Promise.all(browser?.contexts().map((c) => c.close()) ?? []);
    });
    afterAll(() => closeBrowser(browser));

    async function signedIn(): Promise<Page> {
      if (!browser) throw new Error("no browser");
      const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 800 } });
      await context.addInitScript(FILM);
      const page = await context.newPage();
      await page.goto(`${base}/login`);
      await page.locator('input[name="username"]').fill(USERS.ada.name);
      await page.locator('input[name="password"]').fill(USERS.ada.password);
      await page.locator('button[type="submit"]').click();
      // the start page is there for good (WebKit gives up on a page that is still on its way)
      await page.getByRole("heading", { name: "Continue watching" }).waitFor();
      await page.waitForLoadState("networkidle");
      return page;
    }

    const runs = (page: Page) =>
      expect
        .poll(() => page.evaluate("!!window.film.src && !window.film.paused && window.film.time > 0"), {
          timeout: 10_000,
        })
        .toBe(true);
    const at = (page: Page, path: string, timeout = 3_000) =>
      expect.poll(() => new URL(page.url()).pathname, { timeout }).toBe(path);
    /** the last thing Jellyfin heard of a playback that ended */
    const lastStop = () =>
      JSON.parse(String(jf.calls.filter((c) => c.path === "/Sessions/Playing/Stopped").at(-1)?.body ?? "{}"));

    async function watch(page: Page, id: string, length = 2400) {
      await page.goto(`${base}/watch/${id}`);
      await runs(page);
      await page.evaluate(`window.film.length = ${length}`);
    }

    it("goes back to the film's page, and Back from there to where one was before", async () => {
      const page = await signedIn();
      await page.goto(`${base}/item/${IDS.film}`);
      await page
        .getByRole("link", { name: /^(Play|Resume)/ })
        .first()
        .click();
      await runs(page);
      await page.evaluate("window.film.to(5390)");
      await page.evaluate("window.film.end()");
      await at(page, `/item/${IDS.film}`);
      await expect.poll(lastStop).toMatchObject({ ItemId: IDS.film, PositionTicks: 54_000_000_000 });
      await page.goBack();
      await at(page, "/");

      // straight from the start page: the film's page all the same
      await page.locator(`#main a[href="/watch/${IDS.film}"]`).first().click();
      await runs(page);
      await page.evaluate("window.film.end()");
      await at(page, `/item/${IDS.film}`);
      await page.goBack();
      await at(page, "/");
    });

    it("ends a converted film that never says so, without a word about the connection", async () => {
      const page = await signedIn();
      await watch(page, IDS.streamFilm, 5400);
      // its last seconds do not come
      await page.evaluate("window.film.hang(5397)");
      await page.waitForTimeout(8_000);
      expect(await page.getByText("Connection and server look normal").count()).toBe(0);
      await at(page, `/item/${IDS.streamFilm}`, 10_000);
    });

    it("offers the next episode, also of the next season, and goes back to the series after the last one", async () => {
      const page = await signedIn();
      await watch(page, LAST_OF_ONE.Id);
      await page.evaluate("window.film.end()");
      const card = page.getByRole("region", { name: "Next episode" });
      await card.getByText("A New Tide").first().waitFor();
      await card.getByText(/^Starts in \d+ s$/).waitFor();
      await expect.poll(lastStop).toMatchObject({ ItemId: LAST_OF_ONE.Id, PositionTicks: MINUTES_40 });
      await shot(page, `next-${engine.name()}`);

      // nobody is in a hurry
      await card.getByRole("button", { name: "Cancel" }).click();
      expect(await card.getByText(/^Starts in/).count()).toBe(0);
      await page.waitForTimeout(11_000);
      await at(page, `/watch/${LAST_OF_ONE.Id}`);

      await page.keyboard.press("Enter");
      await at(page, `/watch/${FIRST_OF_TWO.Id}`);
      await runs(page);
      await page.evaluate("window.film.length = 2400; window.film.end()");
      await at(page, `/item/${IDS.series}`);
    });

    it("starts the next episode by itself after ten seconds", async () => {
      const page = await signedIn();
      await watch(page, LAST_OF_ONE.Id);
      await page.evaluate("window.film.end()");
      await page.getByRole("region", { name: "Next episode" }).waitFor();
      await at(page, `/watch/${FIRST_OF_TWO.Id}`, 13_000);
      await runs(page);
    });

    it("offers the next episode although the server was away in the last minute", async () => {
      const page = await signedIn();
      await watch(page, LAST_OF_ONE.Id);
      let asked = 0;
      await page.route("**/api/series/*/next*", (route) => {
        asked += 1;
        return route.fulfill({ status: 502, body: "" });
      });
      await page.evaluate("window.film.to(2370)");
      // once, and once more by itself
      await expect.poll(() => asked, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
      await page.unroute("**/api/series/*/next*");
      await page.waitForResponse((r) => /\/api\/series\/.*\/next/.test(r.url()) && r.ok(), { timeout: 8_000 });
      await page.evaluate("window.film.end()");
      await page.getByRole("region", { name: "Next episode" }).waitFor({ timeout: 3_000 });
    });

    it("goes to the series when nobody can say what comes next", async () => {
      const page = await signedIn();
      await watch(page, LAST_OF_ONE.Id);
      await page.route("**/api/series/*/next*", (route) => route.abort());
      await page.evaluate("window.film.end()");
      await at(page, `/item/${IDS.series}`, 8_000);
    });

    it("takes a short episode for one, however long the series says they are", async () => {
      const short = { ...LAST_OF_ONE, Id: hex(0x9e12), IndexNumber: 3, Name: "Eight Minutes" };
      const [source] = short.MediaSources;
      const file = { ...source, Id: hex(0x9f12), RunTimeTicks: 4_800_000_000 };
      jf.state.library = [LAST_OF_ONE, { ...short, MediaSources: [file] }, FIRST_OF_TWO];
      try {
        const page = await signedIn();
        await watch(page, short.Id, 480);
        await page.evaluate("window.film.end()");
        await page.getByRole("region", { name: "Next episode" }).getByText("A New Tide").first().waitFor();
      } finally {
        jf.state.library = [LAST_OF_ONE, FIRST_OF_TWO];
      }
    });

    it("stays where it is when a file breaks off in the middle", async () => {
      const page = await signedIn();
      await watch(page, LAST_OF_ONE.Id);
      await page.evaluate("window.film.length = 900; window.film.end()");
      await page.waitForTimeout(1_000);
      await at(page, `/watch/${LAST_OF_ONE.Id}`);
      await page.getByRole("button", { name: "Play", exact: true }).first().waitFor();
    });
  });
}
