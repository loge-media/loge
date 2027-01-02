// A film while Loge's server is gone for a moment: a restart, an update, a NAS that sleeps (2026-12-27). In Chromium and
// in WebKit. The film is made up (no codecs needed): a <video> that only keeps the time and breaks off when told to.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, chromium, type Page, webkit } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPlayer, DEFAULT_DIST } from "../src/player/server.ts";
import { closeBrowser } from "./close-browser.ts";
import { fakeJellyfin, IDS, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

const jf = fakeJellyfin();
const dataDir = mkdtempSync(join(tmpdir(), "loge-player-away-"));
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

let server: ReturnType<typeof serve>;
let base = "";
/**
 * `gone`: Caddy answers in place of the player. `starting`: Jellyfin is up but has no films yet. `alone`: Loge without
 * Jellyfin. `refused`: no film for this account any more. `list`: gone from the next list of a converted film on.
 */
let state: "there" | "gone" | "starting" | "alone" | "refused" | "list" = "there";
/** lists of a converted film that were handed out */
let lists = 0;

beforeAll(async () => {
  const res = await player.internal.request("http://127.0.0.1:8091/internal/config", {
    method: "PUT",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(testSettings()),
  });
  expect(res.status).toBe(200);
  const answer: typeof player.app.fetch = (req, ...rest) => {
    const { pathname } = new URL(req.url);
    const list = pathname.endsWith(".m3u8");
    if (state === "list" && list) state = "gone";
    if (state === "gone") return new Response(null, { status: 502 });
    // what the player answers for Jellyfin's 503
    if (state === "starting" && pathname.startsWith("/jf/")) return new Response(null, { status: 502 });
    if (state === "refused" && pathname.startsWith("/jf/")) return new Response(null, { status: 403 });
    if (state === "alone" && pathname === "/api/health")
      return Promise.resolve(player.app.fetch(req, ...rest))
        .then((res) => res.json() as Promise<object>)
        .then((health) => Response.json({ ...health, ok: false, jellyfin: false }));
    if (list) lists += 1;
    return player.app.fetch(req, ...rest);
  };
  server = serve({ fetch: answer, port: 0, hostname: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(() => {
  server?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** `film.to(t)` lets it run on from there, `film.breaks(code)` breaks it off, `film.shut` keeps it from opening. */
const FILM = `(() => {
  const say = (...types) => { const el = document.querySelector("video"); if (el) for (const t of types) el.dispatchEvent(new Event(t)); };
  const film = (window.film = {
    paused: true, time: 0, src: "", error: null, opened: 0, shut: false, hangs: false,
    to(t) { film.time = t; say("timeupdate"); },
    end() { film.time = 5400; film.paused = true; say("timeupdate", "pause", "ended"); },
    hang() { film.hangs = true; say("waiting"); },
    // Chromium: paused at once, the event for it comes after the one for the error
    breaks(code) { const ran = !film.paused; film.error = { code }; film.paused = true; say("error"); if (ran) say("pause"); },
  });
  const own = (name, d) => Object.defineProperty(HTMLMediaElement.prototype, name, { configurable: true, ...d });
  own("src", { get: () => film.src, set(v) {
    Object.assign(film, { src: v, time: 0, paused: true, error: null, opened: film.opened + 1 });
    setTimeout(() => film.shut ? film.breaks(4) : say("loadedmetadata", "durationchange"), 20);
  } });
  own("load", { value() {} });
  own("error", { get: () => film.error });
  own("duration", { get: () => 5400 });
  own("readyState", { get: () => (film.src && !film.shut ? 4 : 0) });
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

interface Film {
  paused: boolean;
  time: number;
  opened: number;
}
const film = (page: Page) => page.evaluate("({ ...window.film })") as Promise<Film>;

for (const engine of [chromium, webkit]) {
  // WebKit needs libraries that not every Linux has. CI installs them, so there a missing one is a failure.
  const browser: Browser | null = await engine.launch().catch((e: unknown) => {
    if (engine === chromium || process.env.CI) throw e;
    return null;
  });

  describe.skipIf(!browser)(`a film while the server is away in ${engine.name()}`, () => {
    afterEach(async () => {
      state = "there";
      await Promise.all(browser?.contexts().map((c) => c.close()) ?? []);
    });
    afterAll(() => closeBrowser(browser));

    /** A direct film that runs at 0:20:00. */
    async function watch(id = IDS.film): Promise<Page> {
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
      if (id !== IDS.film) state = "list";
      await page.goto(`${base}/watch/${id}?restart=true`);
      if (id !== IDS.film) return page;
      await expect.poll(async () => (await film(page)).paused, { timeout: 10_000 }).toBe(false);
      await page.evaluate("window.film.to(1200)");
      return page;
    }
    const away = (page: Page) => page.getByText("Loge can't be reached right now");
    const failed = (page: Page) => page.getByText("This can't be played");

    it("says so and goes on at the same place once it is back", async () => {
      const page = await watch();
      await page.waitForTimeout(500); // what was said of the beginning is through
      const before = jf.calls.length;
      state = "gone";
      await page.evaluate("window.film.breaks(2)");
      await away(page).waitFor({ timeout: 5_000 });
      expect(await film(page)).toMatchObject({ opened: 1 });
      state = "there";
      await expect.poll(async () => (await film(page)).paused, { timeout: 8_000 }).toBe(false);
      const { time } = await film(page);
      expect(time).toBeGreaterThanOrEqual(1200);
      expect(time).toBeLessThan(1210);
      expect(await away(page).count()).toBe(0);
      // Jellyfin never heard of the beginning, where a film is for a moment while it opens
      await page.goto(`${base}/`);
      const said = jf.calls
        .slice(before)
        .filter((c) => c.path.startsWith("/Sessions/Playing/"))
        .map((c) => JSON.parse(String(c.body)).PositionTicks);
      expect(said.length).toBeGreaterThan(0);
      expect(Math.min(...said)).toBeGreaterThanOrEqual(12_000_000_000);
    });

    it("goes on in the last seconds, too, and then ends the film like any other", async () => {
      const page = await watch();
      await page.evaluate("window.film.to(5380)");
      state = "gone";
      await page.evaluate("window.film.breaks(2)");
      await away(page).waitFor({ timeout: 5_000 });
      await page.waitForTimeout(4_000); // no end by itself while it waits for the server
      expect(new URL(page.url()).pathname).toBe(`/watch/${IDS.film}`);
      state = "there";
      await expect.poll(async () => (await film(page)).paused, { timeout: 8_000 }).toBe(false);
      expect((await film(page)).time).toBeGreaterThanOrEqual(5380);
      await page.evaluate("window.film.end()");
      await expect.poll(() => new URL(page.url()).pathname, { timeout: 5_000 }).toBe(`/item/${IDS.film}`);
      expect(await away(page).count()).toBe(0);
    });

    it("leaves a film paused that was paused before", async () => {
      const page = await watch();
      await page.evaluate("document.querySelector('video').pause()");
      state = "gone";
      await page.evaluate("window.film.breaks(2)");
      await away(page).waitFor({ timeout: 5_000 });
      state = "there";
      await expect.poll(async () => (await film(page)).opened, { timeout: 8_000 }).toBe(2);
      await page.waitForTimeout(300);
      const { paused, time } = await film(page);
      expect(paused).toBe(true);
      expect(time).toBeGreaterThanOrEqual(1200);
    });

    it("waits for Jellyfin, which answers before it has its films", async () => {
      const page = await watch();
      state = "starting";
      await page.evaluate("window.film.shut = true; window.film.breaks(2)");
      // asked for again, in vain
      await expect.poll(async () => (await film(page)).opened, { timeout: 8_000 }).toBeGreaterThanOrEqual(3);
      expect(await failed(page).count()).toBe(0);
      state = "there";
      await page.evaluate("window.film.shut = false");
      await expect.poll(async () => (await film(page)).paused, { timeout: 8_000 }).toBe(false);
      expect((await film(page)).time).toBeGreaterThanOrEqual(1200);
    });

    it("opens a converted film whose list did not come", async () => {
      const page = await watch(IDS.streamFilm);
      await expect.poll(() => state, { timeout: 10_000 }).toBe("gone");
      await page.waitForTimeout(4_000); // hls.js has given up by itself
      const before = lists;
      state = "there";
      await expect.poll(() => lists, { timeout: 12_000 }).toBeGreaterThan(before);
    });

    it("does not ask again for a film that is refused", async () => {
      const page = await watch();
      state = "refused";
      await page.evaluate("window.film.breaks(2)");
      await failed(page).waitFor({ timeout: 5_000 });
      expect(await film(page)).toMatchObject({ opened: 1 });
    });

    it("names a missing Jellyfin although Loge itself answers quickly", async () => {
      const page = await watch();
      state = "alone";
      await page.evaluate("window.film.hang()");
      await away(page).waitFor({ timeout: 15_000 });
    });

    it("names the server, not the line, when a film only waits", async () => {
      const page = await watch();
      state = "gone";
      await page.evaluate("window.film.hang()");
      await away(page).waitFor({ timeout: 15_000 });
      expect(await page.getByText(/connection is too slow/i).count()).toBe(0);
    });

    it("still says that a broken file cannot be played", async () => {
      const page = await watch();
      await page.evaluate("window.film.breaks(3)");
      await failed(page).waitFor({ timeout: 5_000 });
      expect(await away(page).count()).toBe(0);
    });
  });
}
