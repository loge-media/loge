// What the player shows when something cannot be loaded (one message with "Try again", which goes by itself once the server
// answers), and that long titles leave the buttons on the screen. The real player server, whose answers the page's side
// changes on the way.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, type BrowserContextOptions, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Download, History, MyRequest } from "../src/player/contracts.ts";
import { createPlayer, DEFAULT_DIST } from "../src/player/server.ts";
import { closeBrowser } from "./close-browser.ts";
import { fakeJellyfin, hex, IDS, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";
import { fakeSeerr } from "./fakes/seerr.ts";

const jf = fakeJellyfin();
const seerr = fakeSeerr();
const upstream = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const { host } = new URL(req.url);
  if (host === "jellyfin.test") return jf.app.fetch(req);
  if (host === "seerr.test") return seerr.app.fetch(req);
  throw new TypeError("fetch failed");
}) as typeof fetch;
const dataDir = mkdtempSync(join(tmpdir(), "loge-player-failures-"));
const player = createPlayer({ dataDir, token: TOKEN, dist: DEFAULT_DIST, fetch: upstream, logSink: () => undefined });
const server = serve({ fetch: player.app.fetch, port: 0, hostname: "127.0.0.1" });
let browser: Browser;
let base = "";

beforeAll(async () => {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
  player.settings.save(testSettings());
  browser = await chromium.launch();
});
afterAll(async () => {
  await closeBrowser(browser);
  server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
async function signedIn(options: BrowserContextOptions = {}) {
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 800 }, ...options });
  const page = await context.newPage();
  await page.goto(`${base}/login`);
  await page.locator('input[name="username"]').fill(USERS.ben.name);
  await page.locator('input[name="password"]').fill(USERS.ben.password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(`${base}/`);
  return page;
}

/** Paths that match `what` answer with 503 while `down.now`; `down.asked` counts the questions. */
async function breakable(page: Page, what: RegExp) {
  const down = { now: true, asked: 0 };
  await page.route(
    (url) => what.test(url.pathname),
    (route) => {
      down.asked += 1;
      return down.now ? route.fulfill({ status: 503, json: { error: "unavailable" } }) : route.fallback();
    },
  );
  return down;
}

describe("what cannot be loaded", () => {
  const pages: Array<[name: string, path: string, api: RegExp, there: (page: Page) => Promise<unknown>]> = [
    ["the start page", "/", /^\/api\/home$/, (p) => p.getByRole("link", { name: "Details" }).first().waitFor()],
    ["the library", "/films", /^\/api\/library/, (p) => p.locator("#main li a").first().waitFor()],
    [
      "a title",
      `/item/${IDS.film}`,
      /^\/api\/items\/[0-9a-f]+$/,
      (p) => p.getByRole("heading", { name: "Invented Film", level: 1 }).waitFor(),
    ],
    [
      "the episodes",
      `/item/${IDS.series}`,
      /episodes/,
      (p) => p.getByRole("region", { name: "Episodes" }).getByRole("listitem").first().waitFor(),
    ],
    [
      "the search",
      "/search?q=invented",
      /^\/api\/search$/,
      (p) => p.getByRole("region", { name: "In your library", exact: true }).waitFor(),
    ],
    [
      "the search for requests",
      "/search?q=invented",
      /^\/api\/requests\/search$/,
      (p) => p.getByRole("region", { name: /not in your library/i }).waitFor(),
    ],
    [
      "the history",
      "/history",
      /^\/api\/history/,
      (p) => p.getByRole("heading", { name: "Nothing watched yet" }).waitFor(),
    ],
  ];
  // side by side: each of them waits for the page to ask by itself
  it.concurrent.for(pages)(
    "%s says so with a button, and comes by itself once the server answers",
    async ([_name, path, api, there], { expect }) => {
      const page = await signedIn();
      const down = await breakable(page, api);
      await page.goto(`${base}${path}`);
      const alert = page.locator("#main").getByRole("alert");
      await alert.waitFor();
      expect(await alert.count()).toBe(1);
      const again = page.locator("#main").getByRole("button", { name: "Try again" });
      expect(await again.count()).toBe(1);

      // it asks in the background, and the message stays meanwhile: watched on every change of the page
      await page.evaluate(`
      window.gone = false;
      new MutationObserver(() => { if (!document.querySelector("#main [role=alert]")) window.gone = true; })
        .observe(document.getElementById("main"), { childList: true, subtree: true });
    `);
      const before = down.asked;
      await expect.poll(() => down.asked).toBeGreaterThan(before + 1);
      expect(await page.evaluate("window.gone")).toBe(false);
      expect(down.asked - before).toBe(2);

      down.now = false;
      await there(page);
      expect(await alert.count()).toBe(0);
    },
  );

  it("the button asks at once", async () => {
    const page = await signedIn();
    const down = await breakable(page, /episodes/);
    await page.goto(`${base}/item/${IDS.series}`);
    const episodes = page.getByRole("region", { name: "Episodes" });
    await episodes.getByText("The episodes can't be loaded right now.").waitFor();
    down.now = false;
    await episodes.getByRole("button", { name: "Try again" }).click();
    await episodes.getByRole("listitem").first().waitFor({ timeout: 3_000 });
    expect(await episodes.getByRole("alert").count()).toBe(0);
  });

  it("episodes on their way are not an empty season", async () => {
    const page = await signedIn({ locale: "de-CH" });
    let go = () => {};
    const held = new Promise<void>((r) => {
      go = r;
    });
    await page.route(
      (url) => /episodes/.test(url.pathname),
      async (route) => {
        await held;
        await route.fallback();
      },
    );
    await page.goto(`${base}/item/${IDS.series}`);
    const episodes = page.getByRole("region", { name: "Folgen" });
    await episodes.getByRole("status").waitFor({ state: "attached" });
    const height = async () => (await episodes.boundingBox())?.height ?? 0;
    const loading = await height();
    go();
    await episodes.getByRole("listitem").first().waitFor();
    expect(await episodes.getByRole("status").count()).toBe(0);
    // what is below does not jump
    expect(Math.abs((await height()) - loading)).toBeLessThan(4);
  });

  it("a title that is gone is not asked for again and again", async () => {
    const page = await signedIn();
    let asked = 0;
    page.on("request", (r) => {
      if (r.url().endsWith(`/api/items/${hex(0x999)}`)) asked += 1;
    });
    await page.goto(`${base}/item/${hex(0x999)}`);
    await page.locator("#main").getByRole("alert").waitFor();
    const before = asked;
    await page.waitForTimeout(6_500);
    expect(asked).toBe(before);
  });
});

describe("long titles", () => {
  const WORDS = "An invented title that goes on and on and does not come to its end before the edge of any telephone";
  const FILE = "An.Invented.Title.That.Is.A.File.Name.1080p.WEB-DL.AAC2.0.H.264-NOBODY.and.goes.on.without.a.space.mkv";
  const film = (title: string) => ({
    kind: "Movie" as const,
    name: title,
    year: 2001,
    seriesName: null,
    season: null,
    episode: null,
  });

  /** Every link, button and field of the page is on the screen, and nothing is wider than it. Rows that scroll do not count. */
  const outside = (page: Page) =>
    page.evaluate(`(() => {
      const scrolls = (e) => { for (let p = e.parentElement; p; p = p.parentElement) if (p.matches(".lg-row")) return true; return false; };
      return [...document.querySelectorAll("a, button, input, h1, h2, p, li")]
        .filter((e) => e.checkVisibility() && !scrolls(e) && !e.closest(".sr-only"))
        .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.top < 5000 && (r.right > innerWidth + 1 || r.left < -1) && r.bottom > 0; })
        .map((e) => e.tagName + " " + (e.getAttribute("aria-label") ?? e.textContent).slice(0, 60));
    })()`);

  it.each([
    ["with spaces", WORDS],
    ["of a file", FILE],
  ])("%s leave every button on a phone's screen", async (_name, title) => {
    const page = await signedIn({ ...PHONE, locale: "de-CH" });
    const json = (path: string, body: unknown) =>
      page.route(
        (url) => url.pathname === path,
        (route) => route.fulfill({ json: body }),
      );

    const download = (id: string, state: "ready" | "converting"): Download => ({
      ...{
        id,
        state,
        waiting: null,
        error: null,
        item: { ...film(title), id: IDS.film, poster: null, runtimeTicks: null },
      },
      ...{ mediaSourceId: IDS.source, maxBitrate: null, height: 1080, audio: null, subtitle: null, burnedIn: false },
      ...{
        progress: 0.4,
        secondsLeft: null,
        bytes: 1e9,
        exact: true,
        fileName: "x.mkv",
        contentType: "video/x-matroska",
      },
      ...{ url: null, subtitleUrl: null, createdAt: Date.now(), expiresAt: null },
    });
    await json("/api/downloads", { downloads: [download("a", "ready"), download("b", "converting")] });
    await page.goto(`${base}/`);
    await page.getByRole("button", { name: /ben/ }).click();
    await page.getByRole("menuitem", { name: "Downloads" }).click();
    const list = page.getByRole("dialog");
    await list.getByRole("button", { name: /speichern/i }).click({ trial: true, timeout: 3_000 });
    await list.getByRole("listitem").first().getByRole("button").last().click({ trial: true, timeout: 3_000 });
    expect(await outside(page)).toEqual([]);

    const request = (id: number, over: Partial<MyRequest>): MyRequest => ({
      ...{ id, state: "pending", seasons: null, createdAt: "2026-12-01T10:00:00.000Z", canCancel: true, ...over },
      title: {
        mediaType: "movie",
        tmdbId: id,
        title,
        year: 2001,
        overview: null,
        poster: null,
        availability: "available",
        libraryId: IDS.film,
      },
    });
    await json("/api/requests/mine", {
      requests: [request(1, {}), request(2, { state: "available", canCancel: false })],
    });
    await page.goto(`${base}/requests`);
    await page.getByRole("button", { name: "Zurückziehen" }).click({ trial: true, timeout: 3_000 });
    await page.locator("#main").getByRole("link", { name: "Öffnen" }).click({ trial: true, timeout: 3_000 });
    expect(await outside(page)).toEqual([]);

    const entry = (id: string, item: Partial<History["entries"][number]["item"]>): History["entries"][number] => ({
      ...{
        id,
        person: { id: USERS.ben.id, name: "ben" },
        at: Date.now(),
        timeKnown: true,
        finished: true,
        progress: null,
      },
      item: { ...film(title), id: IDS.film, poster: null, ...item },
    });
    await json("/api/history", {
      entries: [entry("1", {}), entry("2", { kind: "Episode", seriesName: title, season: 1, episode: 2 })],
      ...{ next: null, people: [] },
    });
    await page.goto(`${base}/history`);
    await page.locator("#main li").first().waitFor();
    expect(await outside(page)).toEqual([]);

    await json("/api/search/history", { searches: [{ id: "1", q: title }] });
    await page.goto(`${base}/search`);
    await page.locator("#main li button").last().click({ trial: true, timeout: 3_000 });
    expect(await outside(page)).toEqual([]);

    await page.route(/\/api\/items\/[0-9a-f]+$/, async (route) => {
      const answer = await route.fetch();
      const item = (await answer.json()) as { seasons: Array<{ index: number | null; name: string }> };
      for (const s of item.seasons) Object.assign(s, { index: null, name: title });
      await route.fulfill({ json: { ...item, name: title, tagline: title, overview: title, genres: [title] } });
    });
    await page.goto(`${base}/item/${IDS.series}`);
    await page.getByRole("heading", { level: 1, name: title }).waitFor();
    await page.locator("#main li").first().waitFor();
    expect(await outside(page)).toEqual([]);
  });

  it("and a long name keep the profiles in three even columns", async () => {
    const context = await browser.newContext({ ...PHONE, locale: "en-US" });
    const page = await context.newPage();
    const names = ["Ada", "Bartholomew-Maximilian the Elder", "Cy"];
    await page.route("**/api/profiles", (route) =>
      route.fulfill({ json: { profiles: names.map((name) => ({ name, ask: name !== "Cy" })) } }),
    );
    await page.goto(`${base}/login`);
    const faces = page.locator(".lg-profile-face");
    await faces.first().waitFor();
    const boxes = await Promise.all([0, 1, 2].map((i) => faces.nth(i).boundingBox()));
    const widths = boxes.map((b) => Math.round(b?.width ?? 0));
    expect(new Set(widths).size).toBe(1);
    const tiles = await page
      .locator(".lg-profile")
      .evaluateAll((all) =>
        (all as unknown as Array<{ scrollWidth: number; clientWidth: number }>).map(
          (e) => e.scrollWidth - e.clientWidth,
        ),
      );
    expect(tiles).toEqual([0, 0, 0]);
    const at = boxes.map((b) => b?.x ?? 0) as [number, number, number];
    expect(Math.abs(at[1] - at[0] - (at[2] - at[1]))).toBeLessThan(2);
  });
});
