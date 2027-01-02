// The player's search page in a real browser: suggestions while typing (keys, finger, a television's remote, what a
// screen reader is told) and the last searches, which belong to the account and not to the device.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, type BrowserContextOptions, chromium, type Locator, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPlayer, DEFAULT_DIST } from "../src/player/server.ts";
import { closeBrowser } from "./close-browser.ts";
import { CATALOG_URL, fakeCatalogue, meta } from "./fakes/catalogue.ts";
import { fakeJellyfin, hex, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";
import { fakeSeerr } from "./fakes/seerr.ts";

const jf = fakeJellyfin();
const seerr = fakeSeerr();
const catalogue = fakeCatalogue();
const HILLS = hex(0x7001);
const film = (id: string, Name: string, tmdb: number) => ({
  Id: id,
  Name,
  Type: "Movie",
  LocationType: "FileSystem",
  ProductionYear: 2010,
  ProviderIds: { Tmdb: String(tmdb) },
  MediaSources: [],
});
jf.state.library = [film(HILLS, "Über den Hügeln", 71), film(hex(0x7002), "Harbor Lights", 72)];
catalogue.state.hits = [meta(9001, "Harbor Lane"), meta(9002, "Harbor Lullaby")];

/** The catalogue's search answers after this long. */
let slowMs = 0;
const upstream = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const { host, pathname } = new URL(req.url);
  if (host === "jellyfin.test") return jf.app.fetch(req);
  if (host === "seerr.test") return seerr.app.fetch(req);
  if (host === "aiostreams.test") {
    if (pathname.includes("search")) await new Promise((r) => setTimeout(r, slowMs));
    if (/\/series\/.*search/.test(pathname)) return Response.json({ metas: [] });
    return catalogue.app.fetch(req);
  }
  if (host === "image.tmdb.org") return new Response("PNGDATA", { headers: { "Content-Type": "image/png" } });
  throw new TypeError("fetch failed");
}) as typeof fetch;

const dataDir = mkdtempSync(join(tmpdir(), "loge-player-search-"));
const player = createPlayer({ dataDir, token: TOKEN, dist: DEFAULT_DIST, fetch: upstream, logSink: () => undefined });
const server = serve({ fetch: player.app.fetch, port: 0, hostname: "127.0.0.1" });
let browser: Browser;
let base = "";

beforeAll(async () => {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
});
beforeEach(() => {
  slowMs = 0;
  for (const u of Object.values(USERS)) player.services.searches.clear(u.id);
  player.settings.save(testSettings({ catalog: CATALOG_URL }));
});
afterEach(async () => {
  await Promise.all(browser.contexts().map((c) => c.close()));
});
afterAll(async () => {
  await closeBrowser(browser);
  server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function signIn(page: Page, user: keyof typeof USERS) {
  await page.locator('input[name="username"]').fill(USERS[user].name);
  await page.locator('input[name="password"]').fill(USERS[user].password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(`${base}/`);
}

async function searchPage(options: BrowserContextOptions = {}, user: keyof typeof USERS = "ada") {
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 800 }, ...options });
  const page = await context.newPage();
  await page.goto(`${base}/login`);
  await signIn(page, user);
  await page.goto(`${base}/search`);
  const field = page.getByRole("combobox");
  await field.waitFor();
  const asked: string[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (/^\/api\/(search|requests\/search)/.test(u.pathname)) asked.push(`${r.method()} ${u.pathname}${u.search}`);
  });
  return { page, field, asked, history: () => player.services.searches.of(USERS[user].id).searches.map((x) => x.q) };
}
const recent = (page: Page) => page.getByRole("region", { name: "Recent searches" });
/** The name of the row the field says is marked. */
const marked = (page: Page) =>
  page.evaluate(`(() => {
    const id = document.querySelector("[role=combobox]").getAttribute("aria-activedescendant");
    return id && document.getElementById(id)?.innerText.split("\\n")[0];
  })()`);
const focused = (page: Page) =>
  page.evaluate(`document.activeElement.getAttribute("aria-label") ?? document.activeElement.innerText`);

const hasFocus = (x: Locator) => x.evaluate((e) => (e as unknown as { matches(s: string): boolean }).matches(":focus"));

describe("suggestions while typing", () => {
  it("find the library first, then the catalogue, and ask every service only for a search", async () => {
    const { page, field, asked, history } = await searchPage();
    expect(await field.getAttribute("aria-expanded")).toBe("false");
    // Typed without a pause, however long the machine takes from one letter to the next: the page's clock stands still
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 60_000);
    await field.pressSequentially("harbo");
    await page.clock.resume();
    const list = page.getByRole("listbox", { name: "Suggestions" });
    await list
      .getByRole("group", { name: "Available as a stream" })
      .getByRole("option", { name: "Harbor Lane" })
      .waitFor();
    expect(await field.getAttribute("aria-expanded")).toBe("true");
    expect(await list.getAttribute("id")).toBe(await field.getAttribute("aria-controls"));
    const rows = (await list.getByRole("option").allInnerTexts()).map((x) => x.split("\n")[0]);
    expect(rows.slice(0, 3)).toEqual(["Search for “harbo”", "Harbor Lights", "Harbor Lane"]);
    await page
      .getByRole("status")
      .getByText(/^\d+ suggestions$/)
      .waitFor();
    // the catalogue once, for what was typed when it paused; the search itself not at all, and nothing is remembered
    expect(asked.filter((x) => x.includes("from=catalog"))).toEqual(["GET /api/search/suggest?q=harbo&from=catalog"]);
    expect(asked.filter((x) => !x.includes("/suggest"))).toEqual([]);
    expect(history()).toEqual([]);

    await field.press("Enter");
    await page.getByRole("region", { name: "In your library", exact: true }).waitFor();
    expect(await field.getAttribute("aria-expanded")).toBe("false");
    expect(await list.count()).toBe(0);
    await expect.poll(history).toEqual(["harbo"]);
    // what was searched for is in no address, where a browser would list it for the next one at this device
    expect(page.url()).toBe(`${base}/search`);
  });

  it("go with the arrows: a title opens at once, and Back leads to the search again", async () => {
    const { page, field, history } = await searchPage();
    await field.fill("ueber den");
    await page.getByRole("option", { name: "Über den Hügeln" }).waitFor();
    // the whole list: the catalogue's titles come later, below the library's
    await page.getByRole("option", { name: "Harbor Lullaby" }).waitFor();
    await field.press("ArrowDown");
    expect(await marked(page)).toBe("Search for “ueber den”");
    await field.press("ArrowDown");
    expect(await marked(page)).toBe("Über den Hügeln");
    expect(await page.getByRole("option", { selected: true }).textContent()).toContain("Über den Hügeln");
    await field.press("ArrowDown");
    expect(await marked(page)).toBe("Harbor Lane");
    await field.press("ArrowDown");
    expect(await marked(page)).toBe("Harbor Lullaby");
    // past the last one, and back up
    await field.press("ArrowDown");
    expect(await marked(page)).toBeNull();
    for (const name of ["Harbor Lullaby", "Harbor Lane", "Über den Hügeln"]) {
      await field.press("ArrowUp");
      expect(await marked(page)).toBe(name);
    }
    await field.press("Enter");
    await page.waitForURL(`${base}/item/${HILLS}`);
    await expect.poll(history).toEqual(["Über den Hügeln"]);
    await page.goBack();
    await page.waitForURL(`${base}/search`);
    expect(await field.inputValue()).toBe("ueber den");
    expect(await page.getByRole("listbox").count()).toBe(0);
  });

  it("Escape closes the list, shows the results and keeps the text; nothing is remembered before one is opened", async () => {
    const { page, field, history } = await searchPage();
    await field.fill("harbor");
    await page.getByRole("option", { name: "Harbor Lights" }).waitFor();
    await field.press("Escape");
    expect(await page.getByRole("listbox").count()).toBe(0);
    expect(await field.inputValue()).toBe("harbor");
    const link = page
      .getByRole("region", { name: "In your library", exact: true })
      .getByRole("link", { name: "Harbor Lights" });
    await link.waitFor();
    expect(history()).toEqual([]);
    await link.click();
    await page.waitForURL(`${base}/item/${hex(0x7002)}`);
    await expect.poll(history).toEqual(["harbor"]);
  });

  it("nothing moves when the catalogue answers late: its titles come below the others, and the mark stays", async () => {
    slowMs = 700;
    const { page, field } = await searchPage();
    await field.fill("harbor l");
    const light = page.getByRole("option", { name: "Harbor Lights" });
    await light.waitFor();
    await field.press("ArrowDown");
    await field.press("ArrowDown");
    const before = await light.boundingBox();
    await page.getByRole("option", { name: "Harbor Lullaby" }).first().waitFor();
    expect(await light.boundingBox()).toEqual(before);
    expect(await marked(page)).toBe("Harbor Lights");
  });

  it("a finger on a title opens it; on a phone nothing is wider than the page", async () => {
    const { page, field } = await searchPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await field.tap();
    await field.fill("uber");
    const row = page.getByRole("option", { name: "Über den Hügeln" });
    await row.waitFor();
    expect((await row.boundingBox())?.height).toBeGreaterThanOrEqual(48);
    expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
    await row.tap();
    await page.waitForURL(`${base}/item/${HILLS}`);
  });

  it("searches for the name of a title that can only be asked for", async () => {
    player.settings.save(testSettings({ features: ["films", "series", "requests"] }));
    await player.services.catalogue.popular("Movie");
    const { page, field, history } = await searchPage();
    await field.fill("wanted mov");
    const row = page.getByRole("group", { name: "Not in your library" }).getByRole("option").first();
    await row.waitFor();
    await row.click();
    expect(await field.inputValue()).toBe("Wanted movie 1");
    await page.getByRole("region", { name: "Not in your library" }).getByRole("button").first().waitFor();
    await expect.poll(history).toEqual(["Wanted movie 1"]);
  });

  it("works without them on an older server", async () => {
    const { page, field } = await searchPage();
    await page.route(/\/api\/search\/(suggest|history)/, (r) =>
      r.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not-found"}' }),
    );
    await page.reload();
    await page.getByText("Type at least two letters.").waitFor();
    await field.fill("harbor");
    await page.getByRole("option", { name: "Search for “harbor”" }).click();
    await page.getByRole("region", { name: "In your library", exact: true }).waitFor();
  });
});

describe("the last searches", () => {
  const remember = (user: keyof typeof USERS, ...all: string[]) => {
    for (const q of all) player.services.searches.add(USERS[user].id, q);
  };

  it("are there while the field is empty, search again, and go one by one or all at once", async () => {
    remember("ada", "Lights", "Harbor", "Hills");
    const { page, field, history } = await searchPage();
    await recent(page).getByRole("button", { name: "Harbor", exact: true }).click();
    expect(await field.inputValue()).toBe("Harbor");
    await page.getByRole("region", { name: "In your library", exact: true }).waitFor();
    expect(await recent(page).count()).toBe(0);
    await expect.poll(history).toEqual(["Harbor", "Hills", "Lights"]);

    await field.fill("");
    await recent(page).getByRole("button", { name: "Remove “Hills” from recent searches" }).click();
    await page.getByRole("status").getByText("“Hills” removed.").waitFor();
    expect(await focused(page)).toBe("Remove “Lights” from recent searches");
    await expect.poll(history).toEqual(["Harbor", "Lights"]);
    await recent(page).getByRole("button", { name: "Clear all" }).click();
    await page.getByText("Type at least two letters.").waitFor();
    await expect.poll(history).toEqual([]);
  });

  it("are not there for the next account at the same device, nor on its way back through the pages", async () => {
    const { page, field } = await searchPage();
    await field.fill("harbor");
    await field.press("Enter");
    await page.getByRole("region", { name: "In your library", exact: true }).waitFor();
    await page.getByRole("link", { name: "Films", exact: true }).click();
    await page.waitForURL(`${base}/films`);
    await page.getByRole("button", { name: "Account of ada" }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await signIn(page, "ben");
    await page.getByRole("link", { name: "Search films and series" }).click();
    // typing can begin
    await expect.poll(() => hasFocus(field)).toBe(true);
    await page.getByText("Type at least two letters.").waitFor();
    expect(await recent(page).count()).toBe(0);
    expect(await field.inputValue()).toBe("");
    // the entries of ada's visit are still in the browser's list
    let visits = 0;
    for (let i = 0; i < 8 && !page.url().startsWith("about:"); i++) {
      if (new URL(page.url()).pathname === "/search") {
        visits++;
        await field.waitFor();
        expect(await field.inputValue()).toBe("");
        expect(await page.locator("body").textContent()).not.toMatch(/harbor/i);
      }
      await page.goBack().catch(() => null);
    }
    expect(visits).toBeGreaterThanOrEqual(2);
    await page.goto(`${base}/search`);
    const kept = await page.evaluate("JSON.stringify([{ ...localStorage }, { ...sessionStorage }])");
    expect(String(kept)).not.toMatch(/harbor/i);
  });

  it("and the results work with nothing but a remote's arrows, OK and Back", async () => {
    remember("ada", "Lights", "Harbor");
    const { page, field } = await searchPage({ userAgent: "Mozilla/5.0 (SMART-TV; Tizen 8.0)" });
    await recent(page).waitFor();
    await field.focus();
    const press = async (key: string) => {
      await page.keyboard.press(key);
      return focused(page);
    };
    expect(await press("ArrowDown")).toBe("Harbor");
    expect(await press("ArrowRight")).toBe("Remove “Harbor” from recent searches");
    expect(await press("ArrowLeft")).toBe("Harbor");
    expect(await press("ArrowDown")).toBe("Lights");
    expect(await press("ArrowUp")).toBe("Harbor");
    await page.keyboard.press("Enter");
    const result = page.getByRole("region", { name: "In your library", exact: true }).getByRole("link").first();
    await result.waitFor();
    expect(await hasFocus(field)).toBe(true);
    await page.keyboard.press("ArrowDown");
    expect(await hasFocus(result)).toBe(true);
    await page.keyboard.press("ArrowUp");
    expect(await hasFocus(field)).toBe(true);

    await page.keyboard.type(" li");
    await page.getByRole("listbox").waitFor();
    await page.evaluate(
      `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, keyCode: 10009 }))`,
    );
    await expect.poll(() => page.getByRole("listbox").count()).toBe(0);
    expect(page.url()).toBe(`${base}/search`);
  });

  it("speaks German", async () => {
    remember("ada", "Harbor");
    const { page, field } = await searchPage({ locale: "de-DE" });
    await page.getByRole("region", { name: "Letzte Suchen" }).getByRole("button", { name: "Alle löschen" }).waitFor();
    await field.fill("harbor");
    await page.getByRole("option", { name: "Nach «harbor» suchen" }).waitFor();
    await page.getByRole("group", { name: "In deiner Bibliothek" }).waitFor();
  });
});
