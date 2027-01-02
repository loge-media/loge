// Marking as watched in a real browser: by mouse, by keyboard and by finger, a series only after asking. The built SPA on
// the real player server, with the fakes behind it; names and titles are invented.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, type BrowserContext, type BrowserContextOptions, chromium, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { createPlayer, DEFAULT_DIST } from "../src/player/server.ts";
import { closeBrowser } from "./close-browser.ts";
import { fakeJellyfin, IDS, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";
import { fakeSeerr } from "./fakes/seerr.ts";

const jf = fakeJellyfin();
const seerr = fakeSeerr();
const dir = mkdtempSync(join(tmpdir(), "loge-watched-e2e-"));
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
    return new Response("PNGDATA", { headers: { "Content-Type": "image/png" } });
  }) as typeof fetch,
});

let server: ReturnType<typeof serve>;
let browser: Browser;
let base = "";

beforeAll(async () => {
  player.settings.save(testSettings());
  server = serve({ fetch: player.app.fetch, port: 0, hostname: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
});
afterEach(async () => {
  await Promise.all(browser.contexts().map((c) => c.close()));
  jf.state.marked.clear();
  jf.calls.length = 0;
});
afterAll(async () => {
  await closeBrowser(browser);
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function open(path: string, options: BrowserContextOptions = {}, given?: BrowserContext): Promise<Page> {
  const context =
    given ?? (await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 800 }, ...options }));
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  await page.goto(`${base}/login?redirect=${encodeURIComponent(path)}`);
  await page.locator('input[name="username"]').fill(USERS.ada.name);
  await page.locator('input[name="password"]').fill(USERS.ada.password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(`${base}${path}`);
  return page;
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const marks = () => jf.calls.filter((c) => c.path.startsWith("/UserPlayedItems/")).map((c) => c.method);
const wide = (page: Page) => page.evaluate("document.documentElement.scrollWidth - innerWidth") as Promise<number>;

it("marks a film as watched, which takes it out of 'Continue watching', and back", async () => {
  const page = await open(`/item/${IDS.film}`);
  await page.getByRole("link", { name: /^Resume/ }).waitFor();
  await button(page, "Mark as watched").click();
  await button(page, "Watched").waitFor();
  expect(jf.state.marked.get(IDS.film)).toBe(true);
  // the resume point is gone with it
  await page.getByRole("link", { name: /^Play/ }).waitFor();

  await page.locator("header nav").getByRole("link", { name: "Start" }).click();
  await page.getByRole("region", { name: "Next up" }).waitFor();
  expect(await page.getByRole("region", { name: "Continue watching" }).count()).toBe(0);

  await page.goBack();
  await button(page, "Watched").click();
  await button(page, "Mark as watched").waitFor();
  expect(jf.state.marked.get(IDS.film)).toBe(false);
  expect(marks()).toEqual(["POST", "DELETE"]);
});

it("clears 'Continue watching' and 'Next up' from the start page itself", async () => {
  const page = await open("/");
  await button(page, "Mark “Invented Film” as watched").click();
  await page.getByRole("region", { name: "Continue watching" }).waitFor({ state: "detached" });
  await button(page, "Mark “Invented Series · S1 · E1 · Pilot” as watched").click();
  await page.getByRole("region", { name: "Next up" }).waitFor({ state: "detached" });
  expect(new URL(page.url()).pathname).toBe("/");
  expect([jf.state.marked.get(IDS.film), jf.state.marked.get(IDS.episode)]).toEqual([true, true]);
});

it("asks before it marks a series or a season, and not for an episode; with the keyboard alone", async () => {
  const page = await open(`/item/${IDS.series}`);
  await button(page, "Mark as watched").focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Mark every episode as watched?" });
  await dialog.getByText(/Invented Series: every episode counts as watched/).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  expect(marks()).toEqual([]);
  // the focus is back where it was
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: "Mark as watched" }).focus();
  await page.keyboard.press("Enter");
  await button(page, "Watched").waitFor();
  await button(page, "Season watched").waitFor();
  await button(page, "Mark “Pilot” as unwatched").waitFor();
  expect(marks()).toEqual(["POST"]);

  await button(page, "Season watched").click();
  const back = page.getByRole("dialog", { name: "Mark every episode as unwatched?" });
  await back.getByText(/Invented Series, Season 1: every episode/).waitFor();
  await back.getByRole("button", { name: "Mark as unwatched" }).click();
  await back.waitFor({ state: "detached" });
  await button(page, "Mark season as watched").waitFor();
  expect(jf.calls.findLast((c) => c.method === "DELETE")?.path).toBe(`/UserPlayedItems/${IDS.season}`);

  await button(page, "Mark “Pilot” as watched").focus();
  await page.keyboard.press("Enter");
  await button(page, "Mark “Pilot” as unwatched").waitFor();
  expect(await page.getByRole("dialog").count()).toBe(0);
  expect(jf.calls.findLast((c) => c.method === "POST" && c.path.startsWith("/UserPlayed"))?.path).toBe(
    `/UserPlayedItems/${IDS.episode}`,
  );
});

it("leaves the buttons out on an older server, and the pages work as before", async () => {
  // what a server from before this answers: no `watched`, no `played` of a season
  const context = await browser.newContext({ locale: "en-US" });
  await context.route(/\/api\/(config|items\/[0-9a-f]+)$/, async (r) => {
    const res = await r.fetch();
    const { watched, ...body } = await res.json();
    if (body.seasons) body.seasons = body.seasons.map(({ played, ...s }: { played: boolean }) => s);
    await r.fulfill({ response: res, json: body });
  });
  const page = await open("/", {}, context);
  const none = async () => expect(await page.getByRole("button", { name: /watched/i }).count()).toBe(0);
  await page.getByRole("region", { name: "Next up" }).waitFor();
  await none();
  await page.goto(`${base}/item/${IDS.film}`);
  await page.getByRole("link", { name: /^Resume/ }).waitFor();
  await none();
  await page.goto(`${base}/item/${IDS.series}`);
  await page.getByRole("region", { name: "Episodes" }).getByText("Pilot").first().waitFor();
  await button(page, "Season 1").waitFor();
  await none();
});

it("works with a finger on a phone, in German, and says when it could not be saved", async () => {
  const page = await open(`/item/${IDS.series}`, {
    locale: "de-DE",
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  await button(page, "Staffel als gesehen markieren").tap();
  const dialog = page.getByRole("dialog", { name: "Alle Folgen als gesehen markieren?" });
  await dialog.getByRole("button", { name: "Als gesehen markieren" }).tap();
  await button(page, "Staffel gesehen").waitFor();
  expect(await wide(page)).toBe(0);
  const size = await button(page, "„Pilot“ als ungesehen markieren").boundingBox();
  expect(Math.min(size?.width ?? 0, size?.height ?? 0)).toBeGreaterThanOrEqual(40);

  jf.setDown(true);
  try {
    await button(page, "„Pilot“ als ungesehen markieren").tap();
    await page.getByText("Das konnte nicht gespeichert werden. Bitte nochmals versuchen.").waitFor();
    await button(page, "„Pilot“ als ungesehen markieren").waitFor();
  } finally {
    jf.setDown(false);
  }
});
