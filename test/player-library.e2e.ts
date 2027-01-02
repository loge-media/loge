// The library's lists in a real browser (docs/player.md §2.7k): loaded ahead, another order without an empty page, and never a
// title that is gone or somebody else's. The real player server on loopback, with a Jellyfin that sorts and pages.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPlayer, DEFAULT_DIST } from "../src/player/server.ts";
import { closeBrowser } from "./close-browser.ts";
import { fakeJellyfin, hex, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

interface Film {
  id: string;
  name: string;
  year: number;
  /** who may see it; everybody without it */
  only?: string;
  watched?: number;
}

const film = (n: number, name = `Invented ${String(n).padStart(3, "0")}`): Film => ({
  id: hex(0x5000 + n),
  name,
  year: 1900 + ((n * 37) % 120),
});

const jf = fakeJellyfin();
const dataDir = mkdtempSync(join(tmpdir(), "loge-library-e2e-"));
/** Last added first, as Jellyfin answers for "Newest". */
let films: Film[] = [];
/** What the next lists wait for before Jellyfin answers. */
let hold: Promise<void> | null = null;
/** When set, Jellyfin gives no list. */
let refuses = false;
/** Each list asked of Jellyfin and each cover: `films DateCreated 0`, `cover <id>` */
let asked: string[] = [];
/** The Jellyfin logins seen so far, and those that were there before this test */
const seen = new Set<string>();
let earlier = new Set<string>();

/**
 * Whether a question to Jellyfin is this test's. The page of the test before may still have covers on their way when it is
 * closed, and a busy machine answers them after the next test has begun (#242); each sign-in has a login of its own.
 */
function ours(req: Request): boolean {
  const login = /jftoken\d+/.exec(`${req.headers.get("authorization")} ${req.headers.get("x-emby-token")}`)?.[0];
  if (!login) return true;
  seen.add(login);
  return !earlier.has(login);
}

async function libraryList(req: Request, url: URL): Promise<Response> {
  const q = url.searchParams;
  const [by = ""] = (q.get("SortBy") ?? "").split(",");
  const start = Number(q.get("StartIndex"));
  const kind = q.get("IncludeItemTypes") === "Movie" ? "films" : "series";
  if (ours(req)) asked.push(`${kind} ${by} ${start}`);
  if (refuses) return new Response("down", { status: 503 });
  const who = (await (await jf.app.fetch(new Request("http://jellyfin.test/Users/Me", req))).json()) as {
    Name: string;
  };
  // as it is when the question comes, like the real one
  let all = kind === "films" ? films.filter((f) => !f.only || f.only === who.Name) : [];
  await hold;
  if (by === "SortName") all = [...all].sort((a, b) => a.name.localeCompare(b.name));
  if (by === "ProductionYear") all = [...all].sort((a, b) => b.year - a.year);
  const Items = all.slice(start, start + Number(q.get("Limit"))).map((f) => ({
    Id: f.id,
    Name: f.name,
    Type: "Movie",
    ProductionYear: f.year,
    ImageTags: { Primary: "tagprimary1" },
    UserData: { PlayedPercentage: f.watched ?? 0 },
  }));
  return Response.json({ Items, TotalRecordCount: all.length, StartIndex: start });
}

const upstream = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.host !== "jellyfin.test") throw new TypeError("fetch failed");
  if (url.pathname === "/Items" && url.searchParams.get("EnableTotalRecordCount") === "true") {
    return libraryList(req, url);
  }
  const cover = /^\/Items\/([0-9a-f]{32})\/Images\/Primary$/i.exec(url.pathname)?.[1];
  if (cover && films.some((f) => f.id === cover)) {
    if (ours(req)) asked.push(`cover ${cover}`);
    return new Response(PIXEL, { headers: { "Content-Type": "image/png" } });
  }
  const opened = films.find((f) => url.pathname === `/Items/${f.id}`);
  if (opened) return Response.json({ Id: opened.id, Name: opened.name, Type: "Movie", MediaSources: [] });
  return jf.app.fetch(req);
}) as typeof fetch;

const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const player = createPlayer({
  dataDir,
  token: TOKEN,
  dist: DEFAULT_DIST,
  fetch: upstream,
  failureDelayMs: 0,
  freeBytes: async () => 1e12,
  logSink: () => {},
});

let server: ReturnType<typeof serve>;
let browser: Browser;
let base = "";
let context: BrowserContext;

beforeAll(async () => {
  const res = await player.internal.request("http://127.0.0.1:8091/internal/config", {
    method: "PUT",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(testSettings({ features: ["films", "series"], seerr: null })),
  });
  expect(res.status).toBe(200);
  server = serve({ fetch: player.app.fetch, port: 0, hostname: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
});

afterAll(async () => {
  await closeBrowser(browser);
  server?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  films = Array.from({ length: 150 }, (_, i) => film(150 - i));
  hold = null;
  refuses = false;
  asked = [];
  earlier = new Set(seen);
  context = await browser.newContext({ locale: "en-US", viewport: { width: 390, height: 844 }, hasTouch: true });
});
afterEach(() => context.close());

async function signIn(page: Page, user: keyof typeof USERS = "ada") {
  await page.locator('input[name="username"]').fill(USERS[user].name);
  await page.locator('input[name="password"]').fill(USERS[user].password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(`${base}/`);
}
async function signedIn(user: keyof typeof USERS = "ada") {
  const page = await context.newPage();
  await page.goto(`${base}/login`);
  await signIn(page, user);
  return page;
}

const tab = (page: Page, name: string) => page.locator("nav.lg-tabbar").getByRole("link", { name });
const sortBy = (page: Page, name: string) => page.locator("main fieldset").getByRole("button", { name });
const cards = (page: Page) => page.locator('main ul.grid a[href^="/item/"]');
const names = async (page: Page, n = 3) =>
  (await cards(page).locator("p:first-of-type").allTextContents()).filter((x) => x.startsWith("Invented")).slice(0, n);
const lists = () => asked.filter((x) => !x.startsWith("cover"));
const covers = () => asked.filter((x) => x.startsWith("cover"));
function held() {
  let release = () => {};
  hold = new Promise((done) => {
    release = () => {
      hold = null;
      done();
    };
  });
  return () => release();
}
/** Within the time a busy machine may take. */
const soon = <T>(what: () => T) => expect.poll(what, { timeout: 15_000 });
const NEWEST = ["Invented 150", "Invented 149", "Invented 148"];

describe("the library", () => {
  it("is there when it is opened: the start page has loaded the first page and its covers", async () => {
    const page = await signedIn();
    await soon(covers).toHaveLength(9);
    // one after the other, and the pictures last
    expect(asked.slice(0, 3)).toEqual(["films DateCreated 0", "series DateCreated 0", `cover ${film(150).id}`]);

    held();
    await tab(page, "Films").click();
    await page.waitForURL(`${base}/films`);
    await soon(() => names(page)).toEqual(NEWEST);
    expect(await page.locator("main ul.grid .animate-pulse").count()).toBe(0);
  });

  it("leaves the covers until they are wanted while Jellyfin converts a film for somebody", async () => {
    const other = await browser.newContext();
    const post = async (path: string, data: object) =>
      expect((await other.request.post(`${base}${path}`, { headers: { Origin: base }, data })).status()).toBe(200);
    const report = (event: "start" | "stop") =>
      post(`/api/items/${film(1).id}/progress`, {
        event,
        method: "Transcode",
        mediaSourceId: film(1).id,
        playSessionId: "d".repeat(32),
        positionTicks: 0,
        isPaused: false,
        audioIndex: null,
        subtitleIndex: -1,
      });
    await post("/api/auth/login", { username: USERS.ben.name, password: USERS.ben.password });
    await report("start");
    try {
      const page = await signedIn();
      await soon(lists).toHaveLength(2);
      await page.waitForTimeout(1_500);
      expect(covers()).toEqual([]);

      // what one looks at comes as always
      await tab(page, "Films").click();
      await soon(() => names(page)).toEqual(NEWEST);
      await soon(() => covers().length).toBeGreaterThanOrEqual(9);
    } finally {
      await report("stop");
      await other.close();
    }
  });

  it("loads nothing ahead where data is saved", async () => {
    await context.addInitScript("Object.defineProperty(navigator, 'connection', { value: { saveData: true } })");
    const page = await signedIn();
    await page.getByRole("heading", { name: "Continue watching" }).waitFor();
    await page.waitForTimeout(2_500);
    expect(asked).toEqual([]);
  });

  it("keeps the last list until the next order is there, and says at once that it is on its way", async () => {
    // no list ahead, so that the order has to be waited for
    await context.addInitScript("Object.defineProperty(navigator, 'connection', { value: { saveData: true } })");
    const page = await signedIn();
    await tab(page, "Films").click();
    await soon(() => names(page)).toEqual(NEWEST);

    const release = held();
    await sortBy(page, "A–Z").click();
    await page.locator('main ul.grid[aria-busy="true"]').waitFor();
    expect(await sortBy(page, "A–Z").getAttribute("aria-pressed")).toBe("true");
    expect(await sortBy(page, "A–Z").locator("svg").count()).toBe(1);
    expect(await names(page)).toEqual(NEWEST);
    expect(await page.locator("main ul.grid .animate-pulse").count()).toBe(0);

    release();
    await soon(() => names(page)).toEqual(["Invented 001", "Invented 002", "Invented 003"]);
    expect(await page.locator('main ul.grid[aria-busy="true"]').count()).toBe(0);
    expect(await sortBy(page, "A–Z").locator("svg").count()).toBe(0);
  });

  it("changes the order without waiting once the other lists are there", async () => {
    const page = await signedIn();
    await tab(page, "Films").click();
    await soon(lists).toEqual(
      expect.arrayContaining(["films SortName 0", "films ProductionYear 0", "films CommunityRating 0"]),
    );
    held();
    await sortBy(page, "A–Z").click();
    await soon(() => names(page, 1)).toEqual(["Invented 001"]);
  });

  it("finds the order and the place again on the way back, also in a list of several pages", async () => {
    const page = await signedIn();
    await tab(page, "Films").click();
    await sortBy(page, "A–Z").click();
    await page.waitForURL(`${base}/films?sort=name`);
    await soon(() => names(page, 1)).toEqual(["Invented 001"]);
    const far = page.getByRole("link", { name: "Invented 100" });
    await soon(async () => {
      await page.mouse.wheel(0, 1_500);
      return far.count();
    }).toBe(1);
    await far.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const scrolled = () => page.evaluate("scrollY") as Promise<number>;
    const at = await scrolled();
    expect(at).toBeGreaterThan(4_000);
    await far.click();
    await page.getByRole("heading", { name: "Invented 100", level: 1 }).waitFor();
    // back without an answer from the server: what was there is there
    held();
    await page.goBack();
    await soon(scrolled).toBe(at);
    expect(await sortBy(page, "A–Z").getAttribute("aria-pressed")).toBe("true");
    await far.waitFor();
    // a television's remote goes on from the title it came from
    await soon(() => page.evaluate("document.activeElement?.getAttribute('href')")).toBe(`/item/${film(100).id}`);
  });

  it("brings what was loaded ahead up to date: a new film, one that is gone, one half watched", async () => {
    await context.clock.install();
    const page = await signedIn();
    await soon(covers).toHaveLength(9);
    const [, second, ...rest] = films;
    films = [film(151), { ...(second as Film), watched: 40 }, ...rest];
    await context.clock.fastForward(10_000);
    await tab(page, "Films").click();
    await soon(() => names(page)).toEqual(["Invented 151", "Invented 149", "Invented 148"]);
    await soon(() => page.locator("main ul.grid li:nth-child(2) .bg-track").count()).toBe(1);
    expect(await page.getByRole("link", { name: "Invented 150" }).count()).toBe(0);
  });

  it("confirms a kept list also where the next page is wanted right away, on a large screen", async () => {
    await context.clock.install();
    const page = await signedIn();
    await page.setViewportSize({ width: 2560, height: 1440 });
    await soon(lists).toContain("films DateCreated 0");
    films = [film(151), ...films.slice(1)];
    await context.clock.fastForward(10_000);
    await page.locator("header nav").getByRole("link", { name: "Films" }).click();
    await soon(() => names(page)).toEqual(["Invented 151", "Invented 149", "Invented 148"]);
    await soon(() => cards(page).count()).toBeGreaterThan(60);
    expect(await names(page, 1)).toEqual(["Invented 151"]);
  });

  it("brings only the first page of a long list up to date from the start page", async () => {
    await context.clock.install();
    const page = await signedIn();
    await tab(page, "Films").click();
    await soon(async () => {
      await page.mouse.wheel(0, 3_000);
      return lists().includes("films DateCreated 120");
    }).toBe(true);
    await tab(page, "Start").click();
    await context.clock.fastForward(2 * 60_000);
    asked = [];
    await tab(page, "Search").click();
    await tab(page, "Start").click();
    await soon(lists).toContain("series DateCreated 0");
    expect(lists().filter((x) => x.startsWith("films"))).toEqual(["films DateCreated 0"]);
  });

  it("does not show a list of long ago before the server has confirmed it", async () => {
    await context.clock.install();
    const page = await signedIn();
    await tab(page, "Films").click();
    await soon(() => names(page)).toEqual(NEWEST);
    await tab(page, "Search").click();
    await page.waitForURL(`${base}/search`);
    // meanwhile the newest film is above this account's age limit
    films = films.slice(1);
    await context.clock.fastForward(20 * 60_000);
    const release = held();
    await tab(page, "Films").click();
    await page.locator("main ul.grid .animate-pulse").first().waitFor();
    expect(await cards(page).count()).toBe(0);
    release();
    await soon(() => names(page, 1)).toEqual(["Invented 149"]);
  });

  it("nor when the server does not answer", async () => {
    await context.clock.install();
    const page = await signedIn();
    await tab(page, "Films").click();
    await soon(() => names(page)).toEqual(NEWEST);
    await tab(page, "Search").click();
    await page.waitForURL(`${base}/search`);
    await context.clock.fastForward(20 * 60_000);
    refuses = true;
    asked = [];
    await tab(page, "Films").click();
    await soon(async () => {
      await context.clock.runFor(1_000);
      return page.getByText("The library can't be reached").count();
    }).toBeGreaterThan(0);
    expect(await cards(page).count()).toBe(0);
    expect(lists()).not.toContain("films DateCreated 60");
  });

  it("shows the next account nothing of the last one's, after signing out", async () => {
    films.unshift({ ...film(200), only: "ada" });
    const page = await signedIn();
    await soon(covers).toHaveLength(9);
    await tab(page, "Films").click();
    await soon(() => names(page, 1)).toEqual(["Invented 200"]);
    await page.getByRole("button", { name: "Account of ada" }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await page.waitForURL(/\/login/);
    held();
    await signIn(page, "ben");
    await tab(page, "Films").click();
    await page.locator("main ul.grid .animate-pulse").first().waitFor();
    expect(await cards(page).count()).toBe(0);
  });

  it("forgets everything when another account has signed in from another tab", async () => {
    films.unshift({ ...film(200), only: "ada" });
    await context.clock.install();
    const page = await signedIn();
    await tab(page, "Films").click();
    await soon(() => names(page, 1)).toEqual(["Invented 200"]);

    const other = await context.newPage();
    await other.goto(`${base}/`);
    await other.getByRole("button", { name: "Account of ada" }).click();
    await other.getByRole("menuitem", { name: "Sign out" }).click();
    await other.waitForURL(/\/login/);
    await signIn(other, "ben");

    // the first tab asks who is there when somebody comes back to it
    await context.clock.fastForward(6 * 60_000);
    await page.bringToFront();
    await page.evaluate("window.dispatchEvent(new Event('visibilitychange'))");
    await page.getByRole("button", { name: "Account of ben" }).waitFor();
    await soon(() => names(page, 1)).toEqual(["Invented 150"]);
    // and nothing is left for later, in any order
    held();
    await sortBy(page, "Year").click();
    expect(await page.getByRole("link", { name: "Invented 200" }).count()).toBe(0);
  });
});
