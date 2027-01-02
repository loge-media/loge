// Someone's page in a real browser: there from a title's cast by mouse and by a television's remote, and back to the
// same place. The built SPA on the real player server, with the fakes behind it; names and titles are invented.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, type BrowserContextOptions, chromium, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { PlayerSettings } from "../src/player/contracts.ts";
import { createPlayer, DEFAULT_DIST } from "../src/player/server.ts";
import { closeBrowser } from "./close-browser.ts";
import { CATALOG_URL, fakeCatalogue } from "./fakes/catalogue.ts";
import { fakeJellyfin, hex, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";
import { fakeSeerr } from "./fakes/seerr.ts";

const jf = fakeJellyfin();
const seerr = fakeSeerr();
const catalogue = fakeCatalogue();
const dir = mkdtempSync(join(tmpdir(), "loge-people-e2e-"));
const player = createPlayer({
  dataDir: dir,
  token: TOKEN,
  dist: DEFAULT_DIST,
  failureDelayMs: 0,
  freeBytes: async () => 1e12,
  logSink: () => undefined,
  fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const { host } = new URL(req.url);
    if (host === "jellyfin.test") return jf.app.fetch(req);
    if (host === "seerr.test") return seerr.app.fetch(req);
    if (host === "aiostreams.test") return catalogue.app.fetch(req);
    return new Response("PNGDATA", { headers: { "Content-Type": "image/png" } });
  }) as typeof fetch,
});

const FILM = hex(0x800);
/** The fifteenth of the cast: out of sight until the row is scrolled. */
const VERA = hex(0x70f);
const QUIET = hex(0x701);
const title = (n: number, Name: string, ProductionYear: number, over: Record<string, unknown> = {}) => ({
  ...{ Id: hex(n), Name, ProductionYear, Type: "Movie", LocationType: "FileSystem", Genres: ["Drama"] },
  ...{ ProviderIds: { Tmdb: String(n) }, ImageTags: { Primary: `tag${n}` } },
  People: [{ Id: VERA, Name: "Vera Example", Role: "Captain", Type: "Actor" }],
  ...over,
});

let server: ReturnType<typeof serve>;
let browser: Browser;
let base = "";

function configure(over: Partial<PlayerSettings> = {}) {
  player.settings.save(testSettings(over));
}

beforeAll(async () => {
  const People = Array.from({ length: 20 }, (_, i) => {
    const Id = hex(0x701 + i);
    return { Id, Name: Id === VERA ? "Vera Example" : `Player ${i + 1}`, Role: `Role ${i + 1}`, Type: "Actor" };
  });
  jf.state.library = [
    title(0x800, "The Harbor", 2012, { People, Overview: "An invented film." }),
    ...Array.from({ length: 30 }, (_, i) => title(0x801 + i, `Tide ${i + 1}`, 2011 - i)),
  ];
  jf.state.persons = {
    [VERA]: {
      Name: "Vera Example",
      Overview: "Vera Example grew up by the sea and plays captains. ".repeat(20),
      PremiereDate: "1970-05-02T00:00:00.0000000Z",
      ProductionLocations: ["Example Town"],
      ProviderIds: { Tmdb: "77" },
    },
    [QUIET]: { Name: "Player 1" },
  };
  jf.state.catalogue = [title(0x901, "Far Shore", 2015, { LocationType: "Remote", People: [] })];
  const credit = { mediaType: "movie", releaseDate: "2015-01-01", posterPath: "/farshore0000.jpg", character: "Mate" };
  seerr.credits["77"] = { cast: [{ ...credit, id: 0x901, title: "Far Shore", mediaInfo: null }], crew: [] };
  configure();
  server = serve({ fetch: player.app.fetch, port: 0, hostname: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
});
afterEach(async () => {
  await Promise.all(browser.contexts().map((c) => c.close()));
});
afterAll(async () => {
  await closeBrowser(browser);
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function open(path: string, options: BrowserContextOptions = {}): Promise<Page> {
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 800 }, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  await page.goto(`${base}/login?redirect=${encodeURIComponent(path)}`);
  await page.locator('input[name="username"]').fill(USERS.ada.name);
  await page.locator('input[name="password"]').fill(USERS.ada.password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(`${base}${path}`);
  return page;
}
const vera = (page: Page) => page.getByRole("link", { name: /Vera Example/ });
/** Where the window and the row of the cast are. */
const place = (page: Page) =>
  page.evaluate(
    `[Math.round(scrollY), Math.round(document.querySelector('a[href="/person/${VERA}"]').closest("ul").scrollLeft)]`,
  ) as Promise<[number, number]>;
const wide = (page: Page) => page.evaluate("document.documentElement.scrollWidth - innerWidth") as Promise<number>;

it("opens from a title's cast, and Back is where one was", async () => {
  configure({ catalog: CATALOG_URL });
  const page = await open(`/item/${FILM}`, { viewport: { width: 1280, height: 500 } });
  await vera(page).scrollIntoViewIfNeeded();
  const before = await place(page);
  expect(before[0]).toBeGreaterThan(0);
  expect(before[1]).toBeGreaterThan(0);
  await vera(page).click();
  await page.waitForURL(`${base}/person/${VERA}`);
  await page.getByRole("heading", { level: 1, name: "Vera Example" }).waitFor();
  await page.getByText("Born May 2, 1970 in Example Town").waitFor();
  await page.getByText("Acting", { exact: true }).waitFor();
  const [held, others] = [
    page.getByRole("region", { name: "In your library" }),
    page.getByRole("region", { name: "Available as a stream" }),
  ];
  await others.getByRole("link", { name: /Far Shore/ }).waitFor();
  expect(await held.getByRole("listitem").first().textContent()).toContain("The Harbor");
  expect(await held.getByRole("listitem").nth(1).textContent()).toContain("Tide 12011 · Captain");
  expect(await page.title()).toContain("Vera Example");

  // a long biography opens, and stays open while a title is looked at
  await page.getByRole("button", { name: "Read more" }).click();
  await held.getByRole("link", { name: /Tide 30/ }).scrollIntoViewIfNeeded();
  const deep = await page.evaluate("Math.round(scrollY)");
  await held.getByRole("link", { name: /Tide 30/ }).click();
  await page.getByRole("heading", { level: 1, name: "Tide 30" }).waitFor();
  await page.goBack();
  await page.getByRole("button", { name: "Show less" }).waitFor();
  await expect.poll(() => page.evaluate("Math.round(scrollY)")).toBe(deep);

  await page.goBack();
  await page.waitForURL(`${base}/item/${FILM}`);
  await expect.poll(() => place(page)).toEqual(before);
});

it("works with a television's remote: a press opens it, Back stands on the same person", async () => {
  const page = await open(`/item/${FILM}`);
  await vera(page).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { level: 1, name: "Vera Example" }).waitFor();
  const title = page.getByRole("link", { name: /Tide 7/ });
  await title.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { level: 1, name: "Tide 7" }).waitFor();
  const focused = () => page.evaluate("document.activeElement.getAttribute('href')");
  await page.goBack();
  await expect.poll(focused).toBe(`/item/${hex(0x807)}`);
  await page.goBack();
  await expect.poll(focused).toBe(`/person/${VERA}`);
});

it("is finished on a phone and in German, also for someone nobody knows anything about", async () => {
  configure({ features: ["films", "series"], seerr: null });
  const page = await open(`/person/${QUIET}`, { locale: "de-DE", viewport: { width: 390, height: 844 } });
  await page.getByRole("heading", { level: 1, name: "Player 1" }).waitFor();
  await page.getByText("Schauspiel", { exact: true }).waitFor();
  const held = page.getByRole("region", { name: "In deiner Bibliothek" });
  expect(await held.getByRole("listitem").count()).toBe(1);
  expect(await page.getByText(/Geboren|Weiterlesen/).count()).toBe(0);
  expect(await page.getByRole("region").count()).toBe(1);
  expect(await wide(page)).toBeLessThanOrEqual(0);
  await page.goto(`${base}/person/${VERA}`);
  await page.getByText("Geboren am 2. Mai 1970 in Example Town").waitFor();
  expect(await wide(page)).toBeLessThanOrEqual(0);
  await page.goto(`${base}/person/${hex(0x999)}`);
  await page.getByText("Das gibt es nicht (mehr).").waitFor();
});

it("offers to ask for the others where they can't be played, and remembers it", async () => {
  configure({ features: ["films", "series", "requests"] });
  const page = await open(`/person/${VERA}`);
  const others = page.getByRole("region", { name: "Not in your library" });
  await others.getByText("2015 · Mate").waitFor();
  await others.getByRole("button", { name: "Request" }).click();
  await others.getByText("Requested").waitFor();
});
