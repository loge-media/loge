// The Loge player in a real browser: the built SPA (player/dist) served by the real player server on loopback, with
// the fake Jellyfin and Seerr from test/fakes behind its injected `fetch`. Invented users and titles only; settings and
// hand-offs come in through the internal app, as the controller sends them.
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  chromium,
  firefox,
  type Page,
  type Route,
  webkit,
} from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Feature, PlayerSettings } from "../src/player/contracts.ts";
import { createPlayer, DEFAULT_DIST } from "../src/player/server.ts";
import { closeBrowser } from "./close-browser.ts";
import { CATALOG_URL, fakeCatalogue } from "./fakes/catalogue.ts";
import { fakeJellyfin, hex, IDS, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";
import { readMp4 } from "./fakes/mp4.ts";
import { olderBrowser } from "./fakes/older-browser.ts";
import { fakeSeerr } from "./fakes/seerr.ts";

const ALL: Feature[] = ["films", "series", "streaming", "requests", "keep"];

/** A second version of the invented film (a stream), so the detail page has a version menu. */
const EXTRA_SOURCE = {
  Id: hex(0x3a1),
  Name: "Invented Film 720p stream",
  Protocol: "Http",
  IsRemote: true,
  Container: "mkv",
  MediaStreams: [
    { Type: "Video", Index: 0, Codec: "h264", Width: 1280, Height: 720 },
    { Type: "Audio", Index: 1, Codec: "aac", Language: "eng", Channels: 2, IsDefault: true },
  ],
};

/** When set, the invented film is a stream and its file has been swapped for another one, 1.3 times as long. */
let swapped = false;
const swap = <T extends { MediaSources: Record<string, unknown>[] }>(dto: T): T => ({
  ...dto,
  MediaSources: dto.MediaSources.slice(0, 1).map((m) => ({
    ...m,
    Id: hex(0x3c0),
    ETag: hex(0x3c0),
    RunTimeTicks: 1.3 * 54_000_000_000,
  })),
});
/**
 * When set, the invented film has two streams, the second one small and of this length, and each playback a session of
 * its own. Streams, because files in the library each have a position of their own.
 */
let small: number | null = null;
const SMALL = hex(0x3d0);
const withSmall = <T extends { MediaSources: Record<string, unknown>[] }>(dto: T): T => ({
  ...dto,
  MediaSources: dto.MediaSources.slice(0, 1).flatMap((m) => {
    const video = { Type: "Video", Index: 0, Codec: "h264", Width: 640, Height: 480 };
    const MediaStreams = [video, ...(m.MediaStreams as unknown[]).slice(1)];
    return [m, { ...m, Id: SMALL, Name: "Invented Film 480p", RunTimeTicks: small, MediaStreams }];
  }),
});
let playSessions = 0;
/** When set, Jellyfin finds the film's file to be this long once it is opened. */
let openedTicks: number | null = null;
/** When set, the invented film has a second subtitle in text, a German one. */
let twoTexts = false;
const withTexts = <T extends { MediaSources: Record<string, unknown>[] }>(dto: T): T => ({
  ...dto,
  MediaSources: dto.MediaSources.map((m) => ({
    ...m,
    MediaStreams: [
      ...(m.MediaStreams as unknown[]),
      { Type: "Subtitle", Index: 5, Codec: "subrip", Language: "ger", IsTextSubtitleStream: true },
    ],
  })),
});
/** When set, Jellyfin takes this long to answer for the film. */
let slowMs = 0;
/** When set, the invented film has only these versions. */
let onlySources: unknown[] | null = null;
/** When set, the debrid service still has to fetch the version `later` of the film, and sends a clip of 8 seconds. */
let fetching = false;
const LATER = {
  ...EXTRA_SOURCE,
  Id: hex(0x3e0),
  ETag: hex(0x3e0),
  Name: "🚀 FHD\n🎬 Invented Film (2001) 1080p\n📦 9 GB\n❌ Not Ready 🔍Some add-on",
};
const THERE = {
  ...EXTRA_SOURCE,
  Id: hex(0x3e1),
  Name: "🚀 HD\n🎬 Invented Film (2001) 720p\n📦 4 GB\n⚡Ready 🔍Some add-on",
};
/** A stream as the add-on for the user's own files names it. */
const ownStream = (n: number, line: string) => ({
  ...EXTRA_SOURCE,
  Id: hex(0x3b0 + n),
  Name: `🚀 FHD\n🎬 ${line} \n📦 5 GB \n⚡Ready 📌 In your account 🔍Account \n🔎 Found by title: Invented Film`,
});

const jf = fakeJellyfin();
const seerr = fakeSeerr();
const catalogue = fakeCatalogue();
const dataDir = mkdtempSync(join(tmpdir(), "loge-player-e2e-"));
const logLines: string[] = [];

/** A few seconds of real WebM (recorded in the browser in `beforeAll`), so the invented film actually plays. */
let clip: Uint8Array<ArrayBuffer> | null = null;
/** When set, Jellyfin remembers the position of the last stop report as the film's resume point, as the real one does. */
const resume = { track: false, ticks: null as number | null };

function clipResponse(data: Uint8Array<ArrayBuffer>, range: string | null): Response {
  const total = data.length;
  const m = range ? /bytes=(\d+)-(\d*)/.exec(range) : null;
  const headers = { "Content-Type": "video/webm", "Accept-Ranges": "bytes" };
  if (!m) return new Response(data, { headers });
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return new Response(data.slice(start, end + 1), {
    status: 206,
    headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${total}` },
  });
}

const upstreamFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.host === "jellyfin.test") {
    if (clip && req.method === "GET" && url.pathname.toLowerCase() === `/videos/${IDS.film}/stream.mkv`) {
      return clipResponse(clip, req.headers.get("range"));
    }
    if (resume.track && req.method === "POST" && url.pathname === "/Sessions/Playing/Stopped") {
      resume.ticks = ((await req.clone().json()) as { PositionTicks: number }).PositionTicks;
    }
    const asks = fetching && req.method === "POST" ? req.clone() : null;
    const res = await jf.app.fetch(req);
    if (asks && url.pathname === `/Items/${IDS.film}/PlaybackInfo` && res.ok) {
      const { MediaSourceId } = (await asks.json()) as { MediaSourceId: string };
      const info = (await res.json()) as { MediaSources: Record<string, unknown>[] };
      const own =
        MediaSourceId === LATER.Id ? { ...LATER, RunTimeTicks: 80_000_000, Bitrate: 74_376 } : { Id: MediaSourceId };
      return Response.json({ ...info, MediaSources: info.MediaSources.map((m) => ({ ...m, ...own })) });
    }
    if (twoTexts && url.pathname === `/Items/${IDS.film}/PlaybackInfo` && res.ok) {
      return Response.json(withTexts((await res.json()) as { MediaSources: Record<string, unknown>[] }));
    }
    if (swapped && url.pathname === `/Items/${IDS.film}/PlaybackInfo` && res.ok) {
      return Response.json(swap((await res.json()) as { MediaSources: Record<string, unknown>[] }));
    }
    if ((small || openedTicks) && url.pathname === `/Items/${IDS.film}/PlaybackInfo` && res.ok) {
      const info = withSmall((await res.json()) as { MediaSources: Record<string, unknown>[] });
      if (openedTicks) info.MediaSources = [{ ...info.MediaSources[0], RunTimeTicks: openedTicks }];
      playSessions += 1;
      return Response.json({ ...info, PlaySessionId: hex(0xc000 + playSessions) });
    }
    if (req.method === "GET" && url.pathname === `/Items/${IDS.film}` && res.ok) {
      const item = (await res.json()) as {
        MediaSources: Record<string, unknown>[];
        UserData: Record<string, unknown>;
      };
      await new Promise((done) => setTimeout(done, slowMs));
      // with these a test starts without a resume point, whatever the ones before it played
      const ticks = resume.ticks ?? (small || openedTicks || fetching ? 0 : null);
      const userData =
        ticks === null
          ? item.UserData
          : { ...item.UserData, PlaybackPositionTicks: ticks, PlayedPercentage: ticks ? 10 : 0 };
      return Response.json({
        ...item,
        ...(swapped || small ? { LocationType: "Remote" } : {}),
        UserData: userData,
        MediaSources:
          onlySources ??
          (swapped
            ? swap(item).MediaSources
            : small
              ? withSmall(item).MediaSources
              : twoTexts
                ? withTexts(item).MediaSources
                : [...item.MediaSources, EXTRA_SOURCE]),
      });
    }
    return res;
  }
  if (url.host === "aiostreams.test") return catalogue.app.fetch(req);
  if (url.host === "seerr.test") return seerr.app.fetch(req);
  if (url.host === "image.tmdb.org") return new Response("PNGDATA", { headers: { "Content-Type": "image/png" } });
  throw new TypeError("fetch failed");
}) as typeof fetch;

function startPlayer(dir: string) {
  return createPlayer({
    dataDir: dir,
    token: TOKEN,
    dist: DEFAULT_DIST,
    fetch: upstreamFetch,
    failureDelayMs: 0,
    freeBytes: async () => 1e12,
    logSink: (line) => logLines.push(line),
  });
}

async function listen(app: { fetch: (req: Request) => Response | Promise<Response> }) {
  const srv = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await once(srv, "listening");
  const address = srv.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { srv, base: `http://127.0.0.1:${address.port}` };
}

const player = startPlayer(dataDir);

const internalOf =
  (p: ReturnType<typeof createPlayer>) =>
  (path: string, init: RequestInit = {}) =>
    p.internal.request(`http://127.0.0.1:8091${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...init.headers },
    });
const internal = internalOf(player);

async function configure(over: Partial<PlayerSettings> = {}, send = internal) {
  const res = await send("/internal/config", { method: "PUT", body: JSON.stringify(testSettings(over)) });
  expect(res.status).toBe(200);
}

let server: ReturnType<typeof serve>;
let browser: Browser;
let base = "";
const contexts: BrowserContext[] = [];

beforeAll(async () => {
  if (!existsSync(join(DEFAULT_DIST, "index.html"))) {
    throw new Error("player/dist is missing: run `pnpm build:player` (or `pnpm test:e2e`) first");
  }
  ({ srv: server, base } = await listen(player.app));
  browser = await chromium.launch();
  clip = await recordClip(browser);
});

/** Four seconds of a colour-cycling 64×48 VP8 picture, recorded with MediaRecorder from a canvas. */
async function recordClip(b: Browser): Promise<Uint8Array<ArrayBuffer>> {
  const page = await b.newPage();
  try {
    // A string: the tests' TypeScript has no DOM types.
    const b64 = (await page.evaluate(`(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 48;
      const g = canvas.getContext("2d");
      const recorder = new MediaRecorder(canvas.captureStream(25), { mimeType: "video/webm;codecs=vp8" });
      const chunks = [];
      recorder.ondataavailable = (e) => chunks.push(e.data);
      let frame = 0;
      const timer = setInterval(() => {
        g.fillStyle = "hsl(" + ((frame++ * 15) % 360) + " 80% 50%)";
        g.fillRect(0, 0, 64, 48);
      }, 40);
      const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
      recorder.start();
      await new Promise((resolve) => setTimeout(resolve, 4000));
      recorder.stop();
      await stopped;
      clearInterval(timer);
      const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
      let bin = "";
      for (const x of bytes) bin += String.fromCharCode(x);
      return btoa(bin);
    })()`)) as string;
    return new Uint8Array(Buffer.from(b64, "base64"));
  } finally {
    await page.close();
  }
}

afterAll(async () => {
  await closeBrowser(browser);
  server?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A fresh browser profile (no cookie, no stored language) that records every request URL. */
async function open(options: BrowserContextOptions = {}, from = browser): Promise<{ page: Page; urls: string[] }> {
  const context = await from.newContext({ locale: "en-US", viewport: { width: 1280, height: 800 }, ...options });
  contexts.push(context);
  // The recorded film is four seconds long and stands for one of 90 minutes; the player does not play a stream that short.
  await context.addInitScript(
    `Object.defineProperty(HTMLMediaElement.prototype, "duration", {
      get() { return this.readyState ? (window.fileSeconds ?? 5400) : NaN; },
    })`,
  );
  const page = await context.newPage();
  const urls: string[] = [];
  page.on("request", (r) => urls.push(r.url()));
  return { page, urls };
}

/** With SHOTS set to a folder: a picture for the pull request. */
async function shot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(500); // let it fade in
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

async function closeAll() {
  await Promise.all(contexts.splice(0).map((c) => c.close()));
}

async function signIn(page: Page, user: keyof typeof USERS = "ada", password: string = USERS[user].password) {
  await page.goto(`${base}/login`);
  await page.locator('input[name="username"]').fill(USERS[user].name);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
}

async function signedIn(user: keyof typeof USERS = "ada", options: BrowserContextOptions = {}, from = browser) {
  const opened = await open(options, from);
  await signIn(opened.page, user);
  await opened.page.waitForURL(`${base}/`);
  return opened;
}

const mainNav = (page: Page) => page.locator("header nav");

async function until(check: () => boolean, what: string, ms = 5_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("the Loge player in a browser", () => {
  afterAll(closeAll);

  it("shows the setting-up screen until the controller sends settings, then the sign-in page", async () => {
    const { page } = await open();
    await page.goto(`${base}/`);
    await page.getByRole("heading", { name: "Loge is still setting this up" }).waitFor();

    await configure({ features: ALL });
    await page.reload();
    await page.getByRole("button", { name: "Sign in" }).waitFor();
    expect(page.url()).toContain("/login");
    await closeAll();
  });

  // `_app`'s guard already failed on `/api/auth/me` (not configured) while the root showed the setup screen; the root
  // runs the guards again when the settings arrive.
  it("opens the sign-in page by itself once settings arrive while the setup screen is open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-player-e2e-fresh-"));
    const fresh = startPlayer(dir);
    const { srv, base: freshBase } = await listen(fresh.app);
    try {
      const { page } = await open();
      await page.goto(`${freshBase}/`);
      await page.getByRole("heading", { name: "Loge is still setting this up" }).waitFor();
      await configure({ features: ALL }, internalOf(fresh));
      // The screen polls every 10 s; "Check again" asks at once.
      await page.getByRole("button", { name: "Check again" }).click();
      await page.getByRole("button", { name: "Sign in" }).waitFor({ timeout: 3_000 });
    } finally {
      await closeAll();
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the source of this version and TMDB, in TMDB's own words, in every language", async () => {
    await configure({ features: ALL });
    for (const [locale, account, about, source] of [
      ["en-US", "Account of ada", "About Loge", "Source code of this version (AGPL-3.0)"],
      ["de-DE", "Konto von ada", "Über Loge", "Quellcode dieser Version (AGPL-3.0)"],
    ] as const) {
      const { page } = await signedIn("ada", { locale });
      await page.getByRole("button", { name: account }).click();
      await page.getByRole("menuitem", { name: about }).click();
      const link = page.getByRole("link", { name: source });
      expect(await link.getAttribute("href")).toMatch(
        /^https:\/\/github\.com\/loge-media\/loge(\/tree\/[0-9a-f]{40})?$/,
      );
      const notice =
        "This product uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.";
      await page.getByText(notice, { exact: true }).scrollIntoViewIfNeeded();
      // the picture is really there: neither missing nor held back by the CSP
      const logo = page.getByRole("img", { name: "TMDB" });
      const width = () => logo.evaluate((i) => (i as unknown as { naturalWidth: number }).naturalWidth);
      await expect.poll(width).toBeGreaterThan(0);
      await closeAll();
    }
  });

  it("lists the devices signed in to the app, and signs one out", async () => {
    await configure({ features: ALL });
    const { page } = await signedIn();
    const menu = page.getByRole("button", { name: "Account of ada" });
    await menu.click();
    await page.getByRole("menuitem", { name: "About Loge" }).waitFor();
    // nobody uses the app: no word about it
    expect(await page.getByRole("menuitem", { name: "Devices with the Loge app" }).count()).toBe(0);

    const app = (path: string, init: RequestInit = {}) =>
      fetch(`${base}/api/auth${path}`, { ...init, headers: { "Content-Type": "application/json", ...init.headers } });
    const res = await app("/login", {
      method: "POST",
      body: JSON.stringify({ username: "ada", password: USERS.ada.password, client: "app", device: "Ada's phone" }),
    });
    expect(res.status).toBe(200);
    const bearer = { Authorization: `Bearer ${((await res.json()) as { token: string }).token}` };
    expect((await app("/me", { headers: bearer })).status).toBe(200);

    await page.reload();
    await menu.click();
    await page.getByRole("menuitem", { name: "Devices with the Loge app" }).click();
    const dialog = page.getByRole("dialog", { name: "Devices" });
    await dialog.getByText("Ada's phone", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Sign out Ada's phone" }).click();
    await dialog.getByText("No device is signed in to the Loge app any more.").waitFor();
    expect((await app("/me", { headers: bearer })).status).toBe(401);
    // the browser itself stays signed in
    await page.reload();
    await menu.waitFor();
    await closeAll();
  });

  it("keeps the account menu under the finger while the page behind it scrolls (2026-12-27)", async () => {
    await configure({ features: ALL });
    const { page } = await signedIn("ada", { viewport: { width: 390, height: 844 }, hasTouch: true });
    // A menu opened by touch leaves the page scrollable, and a flick may still be running out.
    await page.getByRole("heading", { name: "Continue watching" }).waitFor();
    await page.getByRole("button", { name: "Account of ada" }).tap();
    const about = page.getByRole("menuitem", { name: "About Loge" });
    await about.click({ trial: true }); // it has finished opening
    // Measured in the same breath as the scroll: a menu that catches up a frame later has lost the tap by then.
    const [scrolled, moved] = (await page.evaluate(`(() => {
      const top = () => document.querySelector('[role="menu"]').getBoundingClientRect().top;
      const before = [scrollY, top()];
      scrollBy({ top: 107, behavior: "instant" });
      return [scrollY - before[0], top() - before[1]];
    })()`)) as [number, number];
    expect(scrolled).toBe(107);
    expect(moved).toBe(0);
    await about.tap();
    await page.getByRole("dialog", { name: "About Loge" }).waitFor();
    await closeAll();
  });

  it("keeps the way back and the title below a phone's status bar", async () => {
    await configure({ features: ALL });
    const { page } = await signedIn("ada", { viewport: { width: 390, height: 844 } });
    await page.goto(`${base}/item/${IDS.film}`);
    const back = page.locator("a.lg-btn-glass, button.lg-btn-glass").first();
    const heading = page.locator("h1").first();
    await heading.waitFor();
    const at = async () => {
      const [b, h, bar] = await Promise.all([
        back.boundingBox(),
        heading.boundingBox(),
        page.locator("header").first().boundingBox(),
      ]);
      if (!b || !h || !bar) throw new Error("not on screen");
      return { back: b.y, end: b.y + b.height, title: h.y, bar: bar.y + bar.height };
    };
    const flat = await at();
    expect(flat.back).toBe(88);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 59, topMax: 59 } });
    await expect.poll(async () => (await at()).back).toBe(88 + 59 - 14);
    const notch = await at();
    expect(notch.back).toBeGreaterThanOrEqual(notch.bar);
    expect(notch.title).toBeGreaterThan(notch.end);
    await closeAll();
  });

  it("opens a profile with one click, asks for a PIN where there is one, and switches back", async () => {
    const one = { requests: false, keep: false };
    await configure({
      profiles: [
        { userId: USERS.ada.id, name: "ada", lock: "pin", ...one },
        // the tile thinks this one is open; Jellyfin knows better (a password set there)
        { userId: USERS.ben.id, name: "ben", lock: "open", requests: true, keep: true },
      ],
    });
    try {
      const { page } = await open();
      await page.goto(`${base}/`);
      await page.getByRole("heading", { name: "Who's watching?" }).waitFor();
      await page.getByRole("button", { name: "ben", exact: true }).click();
      await page.getByLabel("PIN or password").waitFor();
      expect(await page.getByRole("alert").count()).toBe(0); // nobody typed anything wrong
      await page.getByRole("button", { name: "Other profile" }).click();

      await page.getByRole("button", { name: "ada, with PIN" }).click();
      await page.getByLabel("PIN or password").fill("0000");
      await page.getByRole("button", { name: "Open", exact: true }).click();
      await expect.poll(() => page.getByRole("alert").textContent()).toContain("That PIN isn't right.");
      await page.getByLabel("PIN or password").fill(USERS.ada.password);
      await page.keyboard.press("Enter");
      await page.getByRole("heading", { name: "Continue watching" }).waitFor();
      // this profile only watches: no requests anywhere
      expect(await mainNav(page).getByRole("link", { name: "Requests" }).count()).toBe(0);
      await page.goto(`${base}/requests`);
      expect(await page.getByRole("heading", { name: "Requests", level: 1 }).count()).toBe(0);

      await page.goto(`${base}/`);
      await page.getByRole("button", { name: "Account of ada" }).click();
      await page.getByRole("menuitem", { name: "Switch profile" }).click();
      await page.getByRole("heading", { name: "Who's watching?" }).waitFor();
      await page.getByRole("button", { name: "Sign in with a login" }).click();
      await page.locator('input[name="username"]').waitFor();
    } finally {
      await closeAll();
      await configure();
    }
  });

  it("says when the Loge login cannot be checked, instead of blaming the password alone", async () => {
    // nobody listens there: the panel is restarting
    await configure({ loge: { url: "http://127.0.0.1:9", epoch: 0 } });
    try {
      const { page } = await open();
      await page.goto(`${base}/login`);
      await page.getByText("Sign in with your Loge login").waitFor();
      await signIn(page, "ada", "not-the-password");
      await expect.poll(() => page.getByRole("alert").textContent()).toContain("your Loge login can't be checked");
      await page.locator('input[name="password"]').fill(USERS.ada.password);
      await page.locator('button[type="submit"]').click();
      await page.getByRole("heading", { name: "Continue watching" }).waitFor();
    } finally {
      await closeAll();
      await configure();
    }
  });

  it("signs in: a wrong password says so, the right one lands on Start with posters from same-origin /jf/", async () => {
    const { page, urls } = await open();
    await signIn(page, "ada", "not-the-password");
    await expect.poll(() => page.getByRole("alert").textContent()).toContain("Wrong user name or password.");
    expect(page.url()).toContain("/login");

    await page.locator('input[name="password"]').fill(USERS.ada.password);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL(`${base}/`);
    await page.getByRole("heading", { name: "Continue watching" }).waitFor();
    await page.getByRole("heading", { name: "Next up" }).waitFor();
    await page.getByRole("heading", { name: "New films" }).waitFor();
    await expect
      .poll(() => urls.filter((u) => u.startsWith(`${base}/jf/Items/`) && u.includes("/Images/")).length)
      .toBeGreaterThan(0);

    // Every image and API address stays on the player's origin and never carries a Jellyfin token.
    expect(urls.filter((u) => !u.startsWith(base) && !u.startsWith("data:"))).toEqual([]);
    expect(urls.filter((u) => /api_?key/i.test(u))).toEqual([]);
    await closeAll();
  });

  it("shows what was watched lately last on Start, below every other row", async () => {
    await configure({ catalog: CATALOG_URL });
    const { page } = await signedIn();
    const rows = page.locator("#main section h2");
    await page.getByRole("heading", { name: "Popular series" }).waitFor();
    const names = await rows.allTextContents();
    expect(names.slice(0, 2)).toEqual(["Continue watching", "Next up"]);
    expect(names.at(-1)).toBe("Recently watched");
    expect(names.filter((n) => n === "Recently watched")).toHaveLength(1);
    await closeAll();
    await configure();
  });

  it("browses films (with a sort change), a film's versions and heart, and a series' seasons and episodes", async () => {
    const sortedByName = () =>
      jf.calls.filter(
        (c) =>
          c.path === "/Items" && c.query.get("SortBy") === "SortName" && c.query.get("IncludeItemTypes") === "Movie",
      ).length;
    // Counted from here: the open list may fetch the other orders ahead, and a tap right after that asks nothing again.
    const before = sortedByName();
    const { page } = await signedIn();
    await mainNav(page).getByRole("link", { name: "Films" }).click();
    await page.getByRole("heading", { name: "Films", level: 1 }).waitFor();
    await page
      .getByRole("link", { name: /Invented Film/ })
      .first()
      .waitFor();
    await page.getByRole("button", { name: "A–Z" }).click();
    await expect.poll(() => page.getByRole("button", { name: "A–Z" }).getAttribute("aria-pressed")).toBe("true");
    await expect.poll(() => new URL(page.url()).search).toBe("?sort=name");
    await expect.poll(sortedByName).toBeGreaterThan(before);

    await page
      .getByRole("link", { name: /Invented Film/ })
      .first()
      .click();
    await page.getByRole("heading", { name: "Invented Film", level: 1 }).waitFor();
    await page.getByRole("button", { name: "Version: 2 versions" }).click();
    const versions = page.getByRole("menuitemradio");
    await expect.poll(() => versions.count()).toBe(2);
    expect(await versions.allTextContents()).toEqual([
      expect.stringContaining("Library · 1080p"),
      expect.stringContaining("Stream · 720p"),
    ]);
    // Each version names its audio and subtitle languages, in the app's language.
    expect((await versions.allTextContents())[0]).toContain("Audio: German, English · Subtitles: English, French");
    expect((await versions.allTextContents())[1]).toContain("Audio: English");
    await page.keyboard.press("Escape");
    // Beside "Play": what it starts with.
    await page.getByRole("button", { name: "Audio: German" }).waitFor();
    await page.getByRole("button", { name: "Subtitles: English" }).waitFor();

    // With the feature `keep` the heart is "Keep"; it marks the film a favourite in Jellyfin and back.
    const heart = page.getByRole("button", { name: "Keep", exact: true });
    expect(await heart.getAttribute("aria-pressed")).toBe("false");
    await heart.click();
    await page.getByRole("button", { name: "Kept", exact: true }).waitFor();
    expect(jf.state.favorite.has(IDS.film)).toBe(true);
    await page.getByRole("button", { name: "Kept", exact: true }).click();
    await heart.waitFor();
    expect(jf.state.favorite.has(IDS.film)).toBe(false);

    await mainNav(page).getByRole("link", { name: "Series" }).click();
    await page.getByRole("heading", { name: "Series", level: 1 }).waitFor();
    // Gelato's entry and the local copy of the same series show up once.
    await expect.poll(() => page.getByRole("link", { name: /Invented Series/ }).count()).toBe(1);
    await page.getByRole("link", { name: /Invented Series/ }).click();
    await page.getByRole("heading", { name: "Invented Series", level: 1 }).waitFor();
    await page.getByRole("button", { name: "Season 1" }).waitFor();
    await page.getByRole("region", { name: "Episodes" }).getByText("Pilot").first().waitFor();
    await closeAll();
  });

  it("takes a film along: size, no subtitles unless asked for, progress, and a normal MP4 to save (2026-12-25)", async () => {
    await configure({ features: ALL });
    const { page } = await signedIn();
    const converted = () =>
      jf.state.playbackBodies.filter(
        (b) => (b as { DeviceProfile?: { Name?: string } }).DeviceProfile?.Name === "Loge download",
      );
    await page.goto(`${base}/item/${IDS.film}`);
    const button = page.getByRole("button", { name: "Download", exact: true });
    await button.click();
    const dialog = page.getByRole("dialog", { name: "Load onto this device" });
    const sizes = dialog.getByRole("radio");
    await expect.poll(() => sizes.count()).toBe(3);
    expect(await dialog.getByRole("group", { name: "Size" }).locator("label").allTextContents()).toEqual([
      "480p1 Mbit/sabout 689 MB",
      "720p2 Mbit/sabout 1.4 GB",
      "Original1080p · MKV · the file as it is4.2 GB",
    ]);
    expect(await dialog.getByRole("radio", { name: /^720p/ }).isChecked()).toBe(true);
    // the household's language is chosen, and nothing is said about subtitles beyond the box
    expect(await dialog.getByLabel("Audio").inputValue()).toBe("1");
    const box = dialog.getByRole("checkbox", { name: "With subtitles" });
    expect(await box.isChecked()).toBe(false);
    expect(await dialog.getByLabel("Subtitles", { exact: true }).count()).toBe(0);
    await box.check();
    expect(await dialog.getByLabel("Subtitles", { exact: true }).inputValue()).toBe("3");
    // the original has all of it
    await dialog.getByRole("radio", { name: /^Original/ }).check();
    expect(await dialog.getByRole("checkbox").count()).toBe(0);
    expect(await dialog.getByLabel("Audio").count()).toBe(0);
    await dialog.getByRole("radio", { name: /^480p/ }).check();
    await box.uncheck();

    let go = () => {};
    const gate = new Promise<void>((done) => {
      go = done;
    });
    jf.state.onPiece = async (n) => {
      if (n === 2) await gate;
      return undefined;
    };
    await dialog.getByRole("button", { name: "Convert" }).click();
    const list = page.getByRole("dialog", { name: "Downloads" });
    await list.getByText("Converting, 40 %").waitFor();
    expect(await list.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("40");
    expect(converted().at(-1)).toMatchObject({ SubtitleStreamIndex: -1, AudioStreamIndex: 1 });
    // it goes on without anybody looking, and says so when it is done
    await list.getByRole("button", { name: "Close" }).click();
    jf.state.onPiece = null;
    go();
    await page.getByText("Invented Film is ready.").waitFor({ timeout: 10_000 });
    const [saved] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Save", exact: true }).click(),
    ]);
    expect(saved.suggestedFilename()).toBe("Invented Film (2001) 480p.mp4");
    expect(readMp4(readFileSync(await saved.path())).sound).toBe("A0.0;A1.0;A2.0;A3.0;A4.0;");

    // with subtitles they are part of the picture
    await button.click();
    await box.check();
    await dialog.getByRole("button", { name: "Convert" }).click();
    await list.waitFor();
    await expect.poll(() => converted().at(-1)).toMatchObject({ SubtitleStreamIndex: 3 });
    await expect.poll(() => list.getByRole("button", { name: /^Save/ }).count(), { timeout: 5_000 }).toBe(2);
    for (let left = 2; left > 0; left--) {
      await list
        .getByRole("button", { name: /^Remove/ })
        .first()
        .click();
      await expect.poll(() => list.getByRole("button", { name: /^Remove/ }).count()).toBe(left - 1);
    }
    await list.getByText("Nothing here yet.").waitFor();
    await closeAll();
  });

  it("offers a download for every episode, says why not when it can't be, and is off where the server has it off", async () => {
    await configure({ features: ALL });
    const { page } = await signedIn();
    await page.goto(`${base}/item/${IDS.series}`);
    await page.getByRole("button", { name: "Download Pilot" }).click();
    const dialog = page.getByRole("dialog", { name: "Load onto this device" });
    await dialog.getByRole("alert").getByText("This version can't be played right now.").waitFor();
    await page.keyboard.press("Escape");
    jf.state.policy = { EnableContentDownloading: false };
    try {
      await page.goto(`${base}/item/${IDS.film}`);
      await page.getByRole("button", { name: "Download", exact: true }).click();
      await dialog.getByRole("alert").getByText("Your account may not download.").waitFor();
    } finally {
      jf.state.policy = {};
    }
    await configure({ features: ALL, downloads: { maxBytes: 0 } });
    await page.reload();
    await page.getByRole("heading", { name: "Invented Film", level: 1 }).waitFor();
    expect(await page.getByRole("button", { name: "Download", exact: true }).count()).toBe(0);
    await configure({ features: ALL });
    await closeAll();
  });

  // Without the feature `keep` the heart is a plain Jellyfin favourite (docs/player.md), never "Keep".
  it("starts no file that may be another film by itself, and lets the user pick it (2026-12-25)", async () => {
    try {
      // a sequel in better quality next to the film
      await configure({ features: ALL });
      onlySources = [ownStream(1, "Invented Film 2 (2004)"), EXTRA_SOURCE];
      const { page } = await signedIn();
      await page.goto(`${base}/item/${IDS.film}`);
      const play = page.getByRole("link", { name: /Resume|Play/ }).first();
      await expect.poll(() => play.textContent()).toContain("720p");
      await page.getByRole("button", { name: "Version: 2 versions" }).click();
      const last = page.getByRole("group").last();
      await last.getByText("May be another film").waitFor();
      expect(await last.textContent()).toContain("Invented Film 2 (2004)");
      await closeAll();

      // on a phone the name is not cut off: part and year are at its end
      const long = "The Invented Film With A Rather Long Name Part Two (2004)";
      onlySources = [ownStream(1, long), EXTRA_SOURCE];
      const { page: phone } = await signedIn("ada", { viewport: { width: 360, height: 740 } });
      await phone.goto(`${base}/item/${IDS.film}`);
      await phone.getByRole("button", { name: "Version: 2 versions" }).click();
      const name = phone.getByText(long);
      await name.waitFor();
      const cut = await name.evaluate((el) => {
        const { scrollWidth, clientWidth } = el as unknown as { scrollWidth: number; clientWidth: number };
        return scrollWidth > clientWidth;
      });
      expect(cut).toBe(false);
      await closeAll();

      // nothing but the sequel: no "Play", not even from an address or a card that leads straight to the player
      onlySources = [ownStream(1, "Invented Film 2 (2004)")];
      const { page: alone } = await signedIn();
      await alone.goto(`${base}/watch/${IDS.film}`);
      await alone.waitForURL(`${base}/item/${IDS.film}`);
      await alone.getByText(/Loge doesn’t start anything here by itself/).waitFor();
      expect(await alone.getByRole("link", { name: /Resume|Play/ }).count()).toBe(0);
      await alone.getByRole("button", { name: "Version: 1 version" }).click();
      await alone.getByRole("menuitemradio").click();
      await expect
        .poll(() =>
          alone
            .getByRole("link", { name: /Resume|Play/ })
            .first()
            .getAttribute("href"),
        )
        .toContain(`v=${hex(0x3b1)}`);
    } finally {
      onlySources = null;
      await closeAll();
    }
  });

  it("marks a favourite with the heart when the feature keep is off", async () => {
    await configure({ features: ["films", "series", "streaming", "requests"] });
    try {
      const { page } = await signedIn();
      await page.goto(`${base}/item/${IDS.film}`);
      await page.getByRole("heading", { name: "Invented Film", level: 1 }).waitFor();
      expect(await page.getByRole("button", { name: /^Keep|^Kept/ }).count()).toBe(0);
      await page.getByRole("button", { name: "Favourite", exact: true }).click();
      await expect.poll(() => jf.state.favorite.has(IDS.film), { timeout: 3_000 }).toBe(true);
      await expect
        .poll(() => page.getByRole("button", { name: "Favourite", exact: true }).getAttribute("aria-pressed"))
        .toBe("true");
    } finally {
      jf.state.favorite.clear();
      await closeAll();
      await configure({ features: ALL });
    }
  });

  it("search finds a library title, and the stream catalogue only with the feature streaming", async () => {
    const search = async (page: Page) => {
      await page.goto(`${base}/search`);
      await page.getByRole("combobox").fill("Invented");
      await page.keyboard.press("Enter");
      await page.getByRole("region", { name: "In your library" }).getByText("Invented Film").first().waitFor();
    };
    const withStreaming = await signedIn();
    await search(withStreaming.page);
    await withStreaming.page
      .getByRole("region", { name: "Available as a stream" })
      .getByRole("link", { name: "Streamed Film" })
      .waitFor();
    await closeAll();

    await configure({ features: ["films", "series", "keep"] });
    const without = await signedIn();
    await search(without.page);
    expect(await without.page.getByRole("heading", { name: "Available as a stream" }).count()).toBe(0);
    await closeAll();
    await configure({ features: ALL });
  });

  it("plays through /api/items/:id/play with a device profile, a /jf/ address, and reports stop on leaving", async () => {
    const { page } = await signedIn();
    await page.goto(`${base}/item/${IDS.film}`);
    await page.getByRole("heading", { name: "Invented Film", level: 1 }).waitFor();
    const playRequest = page.waitForRequest(
      (r) => r.method() === "POST" && r.url().endsWith(`/api/items/${IDS.film}/play`),
    );
    await page.getByRole("link", { name: /^(Play|Resume)/ }).click();
    const body = (await playRequest).postDataJSON() as Record<string, unknown>;
    expect(body.mediaSourceId).toBe(IDS.source);
    expect(body.profile).toEqual(expect.objectContaining({ DirectPlayProfiles: expect.any(Array) }));
    expect(typeof body.maxBitrate).toBe("number");
    // The player server passes the profile on to Jellyfin, a moment after the browser has sent it.
    await expect
      .poll(() => jf.state.playbackBodies.at(-1))
      .toEqual(expect.objectContaining({ MediaSourceId: IDS.source }));

    const video = page.locator("video");
    await expect.poll(() => video.getAttribute("src")).toMatch(new RegExp(`^/jf/Videos/${IDS.film}/stream\\.mkv\\?`));
    expect(await video.getAttribute("src")).not.toMatch(/api_?key/i);
    await page.getByRole("button", { name: "Back" }).first().waitFor();

    const stops = () => jf.calls.filter((c) => c.path === "/Sessions/Playing/Stopped").length;
    const before = stops();
    // A full navigation away fires `pagehide`: the last report goes out with keepalive.
    await page.goto(`${base}/films`);
    await until(() => stops() > before, "the stop report");
    const stop = jf.calls.filter((c) => c.path === "/Sessions/Playing/Stopped").at(-1);
    expect(JSON.parse(stop?.body ?? "{}")).toEqual(
      expect.objectContaining({ ItemId: IDS.film, MediaSourceId: IDS.source, PlaySessionId: "c".repeat(32) }),
    );
    await closeAll();
  });

  /** Jellyfin calls to a path since the mark `from`. */
  const callsTo = (path: string, from = 0) => jf.calls.slice(from).filter((c) => c.path === path);
  const bodyOf = (call: { body: string } | undefined) => JSON.parse(call?.body ?? "{}") as Record<string, unknown>;
  const playbackSince = (from: number) => jf.state.playbackBodies.slice(from) as Record<string, unknown>[];

  /** From the film's page into the player, until the clip really plays (Jellyfin got the start report). */
  async function playFilm(page: Page) {
    await page.goto(`${base}/item/${IDS.film}`);
    await page.getByRole("heading", { name: "Invented Film", level: 1 }).waitFor();
    const mark = jf.calls.length;
    await page.getByRole("link", { name: /^(Play|Resume)/ }).click();
    await until(() => callsTo("/Sessions/Playing", mark).length > 0, "the start report");
  }

  const playedSeconds = async (page: Page) =>
    (await page.evaluate("document.querySelector('video')?.currentTime ?? 0")) as number;

  it("switches a text subtitle without a new stream, and an image subtitle at the current position", async () => {
    const { page } = await signedIn();
    await playFilm(page);
    await expect.poll(() => playedSeconds(page), { timeout: 5_000 }).toBeGreaterThan(1);
    const mark = jf.calls.length;
    const plays = jf.state.playbackBodies.length;

    await page.getByRole("button", { name: "Audio and subtitles" }).click();
    await page.getByRole("menuitem", { name: /^English · SUBRIP/i }).click();
    await expect
      .poll(
        async () =>
          (await page.evaluate(
            "Array.from(document.querySelector('video').textTracks).map((t) => t.id + ':' + t.mode)",
          )) as string[],
      )
      .toContain("sub-3:showing");
    await page.waitForTimeout(300);
    // Nothing went to the server: no new play request, no stop, the transcode (if any) lives on.
    expect(playbackSince(plays)).toEqual([]);
    expect(callsTo("/Sessions/Playing/Stopped", mark)).toEqual([]);
    expect(callsTo("/Videos/ActiveEncodings", mark)).toEqual([]);
    expect(await playedSeconds(page)).toBeGreaterThan(1);

    // An image track is burned in by the server: a new stream, from where it was.
    await page.getByRole("button", { name: "Audio and subtitles" }).click();
    await page.getByRole("menuitem", { name: /^French/ }).click();
    await until(() => playbackSince(plays).length > 0, "the new play request");
    const asked = playbackSince(plays)[0];
    expect(asked?.SubtitleStreamIndex).toBe(4);
    expect(asked?.MediaSourceId).toBe(IDS.source);
    expect(Number(asked?.StartTimeTicks)).toBeGreaterThan(10_000_000);
    await until(() => callsTo("/Sessions/Playing/Stopped", mark).length === 1, "the old stream's stop");
    await closeAll();
  });

  const menu = (page: Page, name: string | RegExp) => page.getByRole("button", { name });
  /** Of the open menu: one that was just left is still there while it fades out. */
  const option = (page: Page, name: string | RegExp) =>
    page.locator("[role=menu][data-open]").getByRole("menuitemradio", { name });
  const keptPicks = (page: Page) =>
    page.evaluate("JSON.parse(localStorage.getItem('loge-player-titles') ?? '{}')") as Promise<Record<string, unknown>>;

  it("starts in the audio and subtitles picked on the film's page, at once, and again the next time", async () => {
    const { page } = await signedIn("ada", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await page.goto(`${base}/item/${IDS.film}`);
    await menu(page, "Audio: German").tap();
    await option(page, "English").tap();
    await menu(page, "Audio: English").waitFor();
    // By the rules an English film would come without subtitles here.
    await menu(page, /^Subtitles/).tap();
    await option(page, /./).first().waitFor();
    expect(await option(page, /./).allTextContents()).toEqual([
      "Off",
      "English",
      expect.stringMatching(/^French \(forced\).*burned in$/),
    ]);
    await option(page, "English").tap();
    await menu(page, "Subtitles: English").waitFor();

    for (const start of [`/item/${IDS.film}`, "/"]) {
      await page.goto(`${base}${start}`);
      const from = jf.state.playbackBodies.length;
      const mark = jf.calls.length;
      await page
        .getByRole("link", { name: /^(Play|Resume)/ })
        .first()
        .tap();
      await until(() => callsTo("/Sessions/Playing", mark).length > 0, "the start report");
      // One question, no switch afterwards.
      expect(playbackSince(from).map((b) => [b.AudioStreamIndex, b.SubtitleStreamIndex])).toEqual([[2, 3]]);
    }
    // The device's own setting stays as it was, and so does every other title.
    expect(await page.evaluate("localStorage.getItem('loge-player-audio')")).toBeNull();
    await page.goto(`${base}/item/${IDS.film}`);
    await menu(page, "Audio: English").tap();
    await option(page, /^German/).tap();
    await menu(page, "Subtitles: English").tap();
    await option(page, "Off").tap();
    await expect.poll(() => keptPicks(page)).toEqual({ [IDS.film]: { subtitle: null } });
    await menu(page, "Subtitles: Off").tap();
    await option(page, "English").tap();
    // Back to what starts anyway: nothing is left of it.
    await expect.poll(() => keptPicks(page)).toEqual({});
    await closeAll();
  });

  // While a film loads, a browser turns on a text track by its own rules, next to the one that was picked.
  it.each([
    ["chromium", chromium],
    ["webkit", webkit],
    ["firefox", firefox],
  ])(
    "shows the picked subtitle and no other one, also when the film goes on later, in %s (2026-12-27)",
    async (name, engine) => {
      const own = name === "chromium" ? browser : await engine.launch().catch(() => null);
      // CI has WebKit; Firefox is only where somebody installed it
      if (!own && !(process.env.CI && name === "webkit")) return;
      twoTexts = true;
      try {
        const { page } = await signedIn("ada", {}, own as Browser);
        const showing = () =>
          page.evaluate(
            "Array.from(document.querySelector('video')?.textTracks ?? []).filter((t) => t.mode === 'showing').map((t) => t.id)",
          );
        // the start page is there for good (WebKit and Firefox give up on a page that is still on its way)
        await page.getByRole("heading", { name: "Continue watching" }).waitFor();
        await page.waitForLoadState("networkidle");
        await page.goto(`${base}/item/${IDS.film}`);
        await menu(page, /^Subtitles/).click();
        await option(page, "German").click();
        await menu(page, "Subtitles: German").waitFor();
        for (const _ of ["from its page", "and again"]) {
          await playFilm(page);
          await expect.poll(() => playedSeconds(page)).toBeGreaterThan(0.3);
          expect(await showing()).toEqual(["sub-5"]);
        }
        // another one, and none at all
        await page.getByRole("button", { name: "Audio and subtitles" }).click();
        await page.getByRole("menuitem", { name: /^English · SUBRIP/i }).click();
        await expect.poll(showing).toEqual(["sub-3"]);
        await page.waitForTimeout(300);
        expect(await showing()).toEqual(["sub-3"]);
        await page.getByRole("button", { name: "Audio and subtitles" }).click();
        await page.getByRole("menuitem", { name: "Off", exact: true }).click();
        await expect.poll(showing).toEqual([]);
      } finally {
        twoTexts = false;
        await closeAll();
        if (own !== browser) await own?.close();
      }
    },
  );

  it("keeps a switch made in the film for its next start", async () => {
    const { page } = await signedIn();
    await playFilm(page);
    await page.getByRole("button", { name: "Audio and subtitles" }).click();
    await page.getByRole("menuitem", { name: /^English · AAC/ }).click();
    await expect.poll(() => keptPicks(page)).toEqual({ [IDS.film]: { audio: "en" } });
    await page.goto(`${base}/item/${IDS.film}`);
    await menu(page, "Audio: English").waitFor();
    await closeAll();
  });

  it("picks with the keyboard and a television's remote, whose Back only closes the menu", async () => {
    const { page } = await signedIn();
    await page.goto(`${base}/item/${IDS.film}`);
    await page.getByRole("link", { name: /^(Play|Resume)/ }).focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate("!!document.activeElement.closest('[role=menu]')")).toBe(true);
    await page.evaluate(
      `document.activeElement.dispatchEvent(Object.defineProperty(new KeyboardEvent("keydown", { key: "GoBack", bubbles: true, cancelable: true }), "keyCode", { value: 461 }))`,
    );
    await expect.poll(() => option(page, /./).count()).toBe(0);
    expect(page.url()).toContain(`/item/${IDS.film}`);
    await expect.poll(() => page.evaluate("document.activeElement.getAttribute('aria-label')")).toBe("Audio: German");
    await page.keyboard.press("Enter");
    await option(page, "English").waitFor();
    for (let i = 0; i < 4 && (await page.locator("[role=menuitemradio]:focus").textContent()) !== "English"; i++) {
      await page.keyboard.press("ArrowDown");
    }
    await page.keyboard.press("Enter");
    await menu(page, "Audio: English").waitFor();
    await closeAll();
  });

  /** The item's answer in this browser, with these versions instead of its own. */
  async function withVersions(page: Page, id: string, versions: () => Record<string, unknown>[]) {
    await page.route(`**/api/items/${id}`, async (route) => {
      const item = await (await route.fetch()).json();
      await route.fulfill({ json: { ...item, lastVersion: null, versions: versions() } });
    });
  }
  const stream = (id: number, extra: Record<string, unknown> = {}) => ({
    ...{ id: hex(id), origin: "stream", name: "Some stream", height: 1080, hdr: null, videoCodec: null, sizeGb: 5 },
    ...{ audio: [], subtitles: [], languages: [], unsure: false, runtimeTicks: null, bitrate: null },
    ...extra,
  });
  const inFile = (index: number, language: string, isText: boolean) => ({
    ...{ index, language, isText, title: null, codec: "aac", channels: 2, isDefault: false, isForced: false },
  });

  it("offers only wishes for a stream nobody has opened, and what it really has once the server has looked", async () => {
    await configure({ language: { audio: ["original", "de", "en"], ui: "en", country: "US" } });
    const { page } = await signedIn();
    let opened = false;
    const has = { audio: [inFile(1, "ja", false), inFile(2, "en", false)], subtitles: [inFile(3, "de", true)] };
    await withVersions(page, IDS.streamFilm, () => [stream(0x3e0, opened ? has : {})]);
    let looked = () => {};
    const look = new Promise<void>((done) => {
      looked = done;
    });
    let looks = 0;
    await page.route("**/api/items/*/warm", async (route) => {
      looks += 1;
      await look;
      await route.fulfill({ json: { ok: true } });
    });
    await page.goto(`${base}/item/${IDS.streamFilm}`);
    await menu(page, "Audio, if there: German").click();
    await page.getByText("If the stream has it").waitFor();
    await page.keyboard.press("Escape");
    await menu(page, "Subtitles: Automatic").waitFor();
    await expect.poll(() => looks, { timeout: 5_000 }).toBe(1);
    opened = true;
    looked();
    await menu(page, "Audio: English").click();
    await option(page, /./).first().waitFor();
    expect(await option(page, /./).allTextContents()).toEqual(["Japanese", "English"]);
    await page.waitForTimeout(2_500);
    expect(looks).toBe(1);
    await closeAll();
    await configure();
  });

  it("a language that only another version has takes that version", async () => {
    const { page } = await signedIn();
    await withVersions(page, IDS.streamFilm, () => [
      stream(0x3e1, { languages: ["en"], height: 2160 }),
      stream(0x3e2, { languages: ["it"], height: 720 }),
    ]);
    await page.goto(`${base}/item/${IDS.streamFilm}`);
    await page.getByRole("link", { name: /Stream · 4K$/ }).waitFor();
    await menu(page, "Audio: English").click();
    await page.getByText("In another version").waitFor();
    await option(page, /^Italian/).click();
    const asked = page.waitForRequest((r) => r.url().endsWith(`/api/items/${IDS.streamFilm}/play`));
    await page.getByRole("link", { name: /Stream · 720p$/ }).click();
    expect((await asked).postDataJSON().mediaSourceId).toBe(hex(0x3e2));
    // Back to the other version by hand: Italian is not wanted any more.
    await page.goto(`${base}/item/${IDS.streamFilm}`);
    await menu(page, "Audio: Italian").waitFor();
    await menu(page, /^Version/).click();
    await option(page, /4K/).click();
    await menu(page, "Audio: English").waitFor();
    await expect.poll(() => keptPicks(page)).toEqual({});
    await closeAll();
  });

  it("a pick on a series' page counts for its episodes", async () => {
    const { page } = await signedIn();
    const file = {
      origin: "local",
      audio: [{ ...inFile(1, "de", false), isDefault: true }, inFile(2, "en", false)],
      subtitles: [inFile(3, "de", true)],
      languages: ["de", "en"],
    };
    await withVersions(page, IDS.episode, () => [stream(0x3e3, file)]);
    await page.goto(`${base}/item/${IDS.series}`);
    await menu(page, /^Audio: /).click();
    await page.getByText("For this series, on this device").waitFor();
    await option(page, /^(German|English)$/)
      .filter({ hasText: "English" })
      .click();
    await menu(page, /^Subtitles/).click();
    await option(page, "German").click();
    const asked = page.waitForRequest((r) => r.url().endsWith(`/api/items/${IDS.episode}/play`));
    // Not by "Play" on this page, but from the list of its episodes.
    await page.getByRole("region", { name: "Episodes" }).getByRole("link", { name: /Pilot/ }).click();
    expect((await asked).postDataJSON()).toMatchObject({ audioIndex: 2, subtitleIndex: 3 });
    await closeAll();
  });

  it("reports stop at the played position when the player is left inside the app (Back, Stop, browser Back)", async () => {
    const { page } = await signedIn();
    const leaveBy = [
      () => page.getByRole("button", { name: "Back" }).first().click(),
      () => page.getByRole("button", { name: "Stop" }).click(),
      () => page.goBack(),
    ];
    for (const leave of leaveBy) {
      await playFilm(page);
      await expect.poll(() => playedSeconds(page), { timeout: 5_000 }).toBeGreaterThan(1);
      const mark = jf.calls.length;
      await leave();
      await page.waitForURL(`${base}/item/${IDS.film}`);
      await until(() => callsTo("/Sessions/Playing/Stopped", mark).length > 0, "the stop report");
      await until(() => callsTo("/Videos/ActiveEncodings", mark).length > 0, "the transcode clean-up");
      const stop = bodyOf(callsTo("/Sessions/Playing/Stopped", mark)[0]);
      expect(stop).toEqual(expect.objectContaining({ ItemId: IDS.film, PlaySessionId: "c".repeat(32) }));
      expect(Number(stop.PositionTicks)).toBeGreaterThan(10_000_000);
      expect(callsTo("/Sessions/Playing/Stopped", mark)).toHaveLength(1);
    }
    await closeAll();
  });

  it("Back from a player opened directly goes to the title's page instead of leaving the app", async () => {
    const { page } = await signedIn();
    const direct = await page.context().newPage();
    await direct.goto(`${base}/watch/${IDS.film}`);
    await direct.getByRole("button", { name: "Back" }).first().click();
    await direct.waitForURL(`${base}/item/${IDS.film}`);
    await direct.getByRole("heading", { name: "Invented Film", level: 1 }).waitFor();
    await closeAll();
  });

  it("reopening right after closing resumes where the stop report left off", async () => {
    resume.track = true;
    try {
      const { page } = await signedIn();
      await playFilm(page);
      await expect.poll(() => playedSeconds(page), { timeout: 5_000 }).toBeGreaterThan(1.5);
      await page.getByRole("button", { name: "Back" }).first().click();
      await page.waitForURL(`${base}/item/${IDS.film}`);
      await until(() => resume.ticks !== null, "the stop report");
      const stoppedAt = resume.ticks ?? 0;
      expect(stoppedAt).toBeGreaterThan(15_000_000);

      const plays = jf.state.playbackBodies.length;
      await page.getByRole("link", { name: /^Resume/ }).click();
      await until(() => playbackSince(plays).length > 0, "the play request");
      expect(playbackSince(plays)[0]?.StartTimeTicks).toBe(stoppedAt);
    } finally {
      resume.track = false;
      resume.ticks = null;
      await closeAll();
    }
  });

  it("does not use a resume point in a file of another length, and says so (2026-12-25)", async () => {
    const starts = () => jf.state.playbackBodies.map((b) => (b as { StartTimeTicks: number }).StartTimeTicks);
    try {
      resume.ticks = 15_000_000;
      const { page } = await signedIn();
      const note = page.getByText("This version has a different length, so it starts at the beginning.");
      let from = starts().length;
      await page.goto(`${base}/watch/${IDS.film}`);
      await expect.poll(() => starts().length).toBeGreaterThan(from);
      await page.waitForTimeout(500);
      expect(starts().slice(from).at(-1)).toBe(15_000_000);
      expect(await note.count()).toBe(0);

      swapped = true;
      from = starts().length;
      await page.goto(`${base}/watch/${IDS.film}`);
      await note.waitFor();
      expect(starts().slice(from).at(-1)).toBe(0);
    } finally {
      swapped = false;
      resume.ticks = null;
      await closeAll();
    }
  });

  const HOUR_AND_HALF = 54_000_000_000;
  const TWO_HOURS = 72_000_000_000;
  it.each([
    ["of the same length", HOUR_AND_HALF, 0],
    ["of another length", TWO_HOURS, 0],
    ["while the page still shows the answer from before", TWO_HOURS, 1_500],
  ])("Resume goes on in the version picked before, right after Back, %s (2026-12-25)", async (_, ticks, slow) => {
    resume.track = true;
    small = ticks;
    try {
      const { page } = await signedIn();
      await page.goto(`${base}/item/${IDS.film}`);
      await page.getByRole("button", { name: "Version: 2 versions" }).click();
      await page.getByRole("menuitemradio", { name: /480p/ }).click();
      await page.keyboard.press("Escape");
      const mark = jf.calls.length;
      await page.getByRole("link", { name: /^(Play|Resume)/ }).click();
      await until(() => callsTo("/Sessions/Playing", mark).length > 0, "the start report");
      await expect.poll(() => playedSeconds(page), { timeout: 5_000 }).toBeGreaterThan(1);
      slowMs = slow;
      await page.getByRole("button", { name: "Back" }).first().click();
      await until(() => resume.ticks !== null, "the stop report");

      const plays = jf.state.playbackBodies.length;
      await page.getByRole("link", { name: slow ? /^Play/ : /^Resume/ }).click();
      await until(() => playbackSince(plays).length > 0, "the play request");
      await page.waitForTimeout(300);
      const asked = playbackSince(plays).map((b) => [b.MediaSourceId, b.StartTimeTicks]);
      expect(asked).toEqual([[SMALL, resume.ticks]]);
      expect(await page.getByText(/This version has a different length/).count()).toBe(0);
    } finally {
      resume.track = false;
      resume.ticks = null;
      small = null;
      slowMs = 0;
      await closeAll();
    }
  });

  it("a look into a version of another length costs neither its place nor Jellyfin's position (2026-12-25)", async () => {
    resume.track = true;
    small = TWO_HOURS;
    try {
      const { page } = await signedIn();
      const first = jf.calls.length;
      const note = page.getByText("This version has a different length, so it starts at the beginning.");
      const switchTo = async (name: RegExp) => {
        const plays = jf.state.playbackBodies.length;
        await page.getByRole("button", { name: "Version", exact: true }).click();
        await page.getByRole("menuitem", { name }).click();
        await until(() => playbackSince(plays).length > 0, "the play request");
        await page.waitForTimeout(700); // it plays for a moment
        return playbackSince(plays).at(-1);
      };
      await playFilm(page);
      await expect.poll(() => playedSeconds(page), { timeout: 5_000 }).toBeGreaterThan(1);
      // the clip is short: slowly, or it ends before the test is through
      await page.evaluate(
        "(() => { const v = document.querySelector('video'); v.defaultPlaybackRate = v.playbackRate = 0.1; })()",
      );
      expect(await switchTo(/480p/)).toMatchObject({ MediaSourceId: SMALL, StartTimeTicks: 0 });
      await note.waitFor();
      const leftAt = resume.ticks ?? 0;
      expect(leftAt).toBeGreaterThan(10_000_000);

      // and back: where it was
      const again = await switchTo(/1080p/);
      expect(again?.MediaSourceId).toBe(IDS.source);
      expect(Math.abs(Number(again?.StartTimeTicks) - leftAt)).toBeLessThan(1_000_000);
      const mark = jf.calls.length;
      await switchTo(/480p/);
      // leaving from the wrong version: "Resume" still means the other one
      const back = resume.ticks ?? 0;
      await page.getByRole("button", { name: "Back" }).first().click();
      await until(() => callsTo("/Videos/ActiveEncodings", mark).length > 1, "the transcode clean-up");
      const told = jf.calls
        .slice(first)
        .filter((c) => c.path.startsWith("/Sessions/Playing") && c.body.includes(SMALL));
      expect(told).toEqual([]);
      expect(resume.ticks).toBe(back);
      const plays = jf.state.playbackBodies.length;
      await page.getByRole("link", { name: /^Resume/ }).click();
      await until(() => playbackSince(plays).length > 0, "the play request");
      expect(playbackSince(plays)[0]).toMatchObject({ MediaSourceId: IDS.source, StartTimeTicks: back });
    } finally {
      resume.track = false;
      resume.ticks = null;
      small = null;
      await closeAll();
    }
  });

  it("works in the oldest browsers the build is made for, from the sign-in to the film", async () => {
    const { page } = await open();
    await page.addInitScript(await olderBrowser("player/vite.config.ts"));
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await signIn(page);
    await page.getByRole("heading", { name: "Continue watching" }).waitFor();
    // the first of what they lack that Loge used without asking (2026-12-27): it said "not connected" on every page
    expect(await page.evaluate("typeof AbortSignal.any")).toBe("undefined");
    await mainNav(page).getByRole("link", { name: "Films" }).click();
    await page.getByRole("link", { name: "Invented Film" }).first().waitFor();
    await mainNav(page).getByRole("link", { name: "Series" }).click();
    await page.getByRole("link", { name: "Invented Series" }).first().waitFor();
    await page.goto(`${base}/search`);
    await page.getByRole("combobox").fill("invented");
    await page.getByRole("option", { name: "Invented Film" }).first().waitFor();
    await page.goto(`${base}/history`);
    await page.getByRole("heading", { level: 1 }).waitFor();
    await page.locator("header button").last().click();
    await page.getByRole("menuitem").first().waitFor();
    await playFilm(page);
    await expect.poll(() => playedSeconds(page)).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Back" }).first().click();
    await page.getByRole("heading", { name: "Invented Film", level: 1 }).waitFor();
    expect(errors).toEqual([]);
    await closeAll();
  });

  it("tells Jellyfin nothing about a clip that plays instead of the film", async () => {
    openedTicks = 200_000_000; // 20 seconds
    try {
      const { page } = await signedIn();
      const mark = jf.calls.length;
      await page.goto(`${base}/watch/${IDS.film}`);
      await expect.poll(() => playedSeconds(page), { timeout: 5_000 }).toBeGreaterThan(1);
      await page.getByRole("button", { name: "Back" }).first().click();
      await until(() => callsTo("/Videos/ActiveEncodings", mark).length > 0, "the transcode clean-up");
      expect(jf.calls.slice(mark).filter((c) => c.path.startsWith("/Sessions/Playing"))).toEqual([]);
    } finally {
      openedTicks = null;
      await closeAll();
    }
  });

  it("asks Jellyfin for the piece to start with before the stream's header, also after a try without an answer", async () => {
    const { page } = await signedIn();
    const asked: string[] = [];
    // Later than hls.js waits (10 s), like a server that converts slowly; the second try gets its answer.
    await page.route(/\/hls1\//, async (route) => {
      const name = new URL(route.request().url()).pathname.split("/").at(-1) ?? "";
      asked.push(name);
      if (asked.length > 1) await route.fulfill({ body: "SEGMENT", contentType: "video/mp4" });
    });
    await page.goto(`${base}/watch/${IDS.streamFilm}`);
    await until(() => asked.length > 0, "the first piece");
    await page.waitForTimeout(500);
    expect(asked).toEqual(["0.mp4"]);
    await until(() => asked.length > 2, "the second try and the header", 15_000);
    expect(asked.slice(0, 3)).toEqual(["0.mp4", "0.mp4", "-1.mp4"]);
    await closeAll();
  });

  it("says that the debrid service is still fetching a version, and offers the others (2026-12-26)", async () => {
    await configure({ features: ALL });
    fetching = true;
    onlySources = [LATER, THERE];
    jf.state.original.data = "c".repeat(74_376);
    try {
      const { page } = await signedIn();
      const plays = jf.state.playbackBodies.length;
      const mark = jf.calls.length;
      const asked = () => playbackSince(plays).map((b) => b.MediaSourceId);
      // by itself it starts what is ready
      await page.goto(`${base}/watch/${IDS.film}`);
      await expect.poll(() => playedSeconds(page), { timeout: 5_000 }).toBeGreaterThan(0.5);
      expect(asked()).toEqual([THERE.Id]);
      // switching over goes on with what plays
      await page.getByRole("button", { name: "Version", exact: true }).click();
      await page.getByRole("menuitem", { name: /9 GB · not ready yet$/ }).click();
      await page.getByText(/doesn't have this version ready yet/).waitFor();
      expect(await page.getByRole("alert").count()).toBe(0);

      // picked by hand: no other one in its place without a word
      await page.goto(`${base}/watch/${IDS.film}?v=${LATER.Id}`);
      const box = page.getByRole("alert");
      await box.getByText(/only just started to fetch it, which can take minutes, but also hours/).waitFor();
      await shot(page, "not-ready");
      expect(asked()).toEqual([THERE.Id, LATER.Id, LATER.Id]);
      await box.getByRole("button", { name: "Choose another version" }).click();
      await shot(page, "other-version");
      await page.getByRole("menuitem", { name: /4 GB$/ }).click();
      await expect.poll(() => playedSeconds(page), { timeout: 5_000 }).toBeGreaterThan(0.5);
      expect(await box.count()).toBe(0);

      // nothing but that one: the same words, not "no playable version"
      onlySources = [LATER];
      await page.goto(`${base}/watch/${IDS.film}`);
      await box.getByText(/doesn't have this version ready yet/).waitFor();
      expect(await box.getByRole("button").allTextContents()).toEqual(["Try again"]);
      const told = jf.calls.slice(mark).filter((c) => c.path === "/Sessions/Playing" && c.body.includes(LATER.Id));
      expect(told).toEqual([]);

      // and for a download
      await page.goto(`${base}/item/${IDS.film}`);
      await page.getByRole("button", { name: "Download", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Load onto this device" });
      await dialog.getByText(/doesn't have this version yet .* starts by itself once it is ready/).waitFor();
      await shot(page, "download");
      await dialog.getByRole("button", { name: "Load when ready" }).click();
      const list = page.getByRole("dialog", { name: "Downloads" });
      await list.getByText("Waiting for the debrid service, starts by itself once it is ready").waitFor();
      // nobody knows how far it is
      expect(await list.getByRole("progressbar").count()).toBe(0);
      await shot(page, "waiting");
      await list.getByRole("button", { name: /^Stop and remove/ }).click();
      await list.getByText("Nothing here yet.").waitFor();
    } finally {
      fetching = false;
      onlySources = null;
      jf.state.original = {};
      await closeAll();
    }
  });

  it("does not play a clip Jellyfin takes for the film, nor count it as watched", async () => {
    await configure({ features: ALL });
    try {
      const { page } = await signedIn();
      await page.addInitScript("window.fileSeconds = 8");
      const mark = jf.calls.length;
      onlySources = [{ ...THERE, Id: IDS.source }, EXTRA_SOURCE];
      await page.goto(`${base}/watch/${IDS.film}?v=${IDS.source}`);
      await page
        .getByRole("alert")
        .getByText(/doesn't have this version ready yet/)
        .waitFor();
      await page.getByRole("button", { name: "Back" }).first().click();
      await until(() => callsTo("/Videos/ActiveEncodings", mark).length > 0, "the clean-up");
      expect(jf.calls.slice(mark).filter((c) => c.path.startsWith("/Sessions/Playing"))).toEqual([]);
    } finally {
      onlySources = null;
      await closeAll();
    }
  });

  it("an explicit switch to a version that can't play says so and keeps the current one", async () => {
    const { page } = await signedIn();
    await playFilm(page);
    const mark = jf.calls.length;
    const plays = jf.state.playbackBodies.length;
    await page.getByRole("button", { name: "Version", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Stream · 720p/ }).click();
    await page.getByText("This version can't be played right now.").waitFor();
    await page.waitForTimeout(300);
    // Exactly the version asked for, no silent move to another one, and the current stream was not stopped.
    expect(playbackSince(plays).map((b) => b.MediaSourceId)).toEqual([EXTRA_SOURCE.Id]);
    expect(callsTo("/Sessions/Playing/Stopped", mark)).toEqual([]);
    expect(await page.locator("video").getAttribute("src")).toMatch(
      new RegExp(`^/jf/Videos/${IDS.film}/stream\\.mkv\\?`),
    );
    expect(await page.getByRole("alert").count()).toBe(0);
    await closeAll();
  });

  it("asks only for its settings, the session and the profiles before sign-in, and a lost session leads back to it", async () => {
    const { page, urls } = await open();
    await page.goto(`${base}/`);
    await page.getByRole("button", { name: "Sign in" }).waitFor();
    const before = new Set(urls.filter((u) => u.startsWith(`${base}/api/`)).map((u) => new URL(u).pathname));
    expect([...before].sort()).toEqual(["/api/auth/me", "/api/config", "/api/profiles"]);

    await page.locator('input[name="username"]').fill(USERS.ada.name);
    await page.locator('input[name="password"]').fill(USERS.ada.password);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL(`${base}/`);
    await page.getByRole("heading", { name: "Continue watching" }).waitFor();
    // The session ends behind the app's back: the next page's call answers 401.
    await page.context().clearCookies();
    await mainNav(page).getByRole("link", { name: "Films" }).click();
    await page.getByRole("button", { name: "Sign in" }).waitFor();
    expect(new URL(page.url()).searchParams.get("redirect")).toBe("/films");
    await closeAll();
  });

  // Before, the page went to the sign-in under the pointer of whoever was about to click, and forgot where to (#206).
  it("a lost session takes nobody away before their next step, whatever the page loads ahead", async () => {
    const { page } = await open();
    let release = () => {};
    let answer: Promise<void>;
    const holdBack = () => {
      answer = new Promise((done) => {
        release = done;
      });
    };
    const asked: string[] = [];
    const answered: string[] = [];
    const gone = async (route: Route) => {
      const path = new URL(route.request().url()).pathname;
      asked.push(path);
      await answer;
      await route.fulfill({ status: 401, json: { error: "unauthorized" } });
      answered.push(path);
    };
    holdBack();
    await page.route("**/api/library/**", gone);
    await page.route("**/api/items/**", gone);
    const start = () => page.getByRole("heading", { name: "Continue watching" }).waitFor();
    const redirected = async () => {
      await page.getByRole("button", { name: "Sign in" }).waitFor();
      return new URL(page.url()).searchParams.get("redirect");
    };
    const stays = async () => {
      await page.waitForTimeout(500);
      expect(page.url()).toBe(`${base}/`);
    };

    // the lists the start page loads ahead
    await page.goto(`${base}/`);
    await page.getByRole("button", { name: "Sign in" }).waitFor();
    await page.locator('input[name="username"]').fill(USERS.ada.name);
    await page.locator('input[name="password"]').fill(USERS.ada.password);
    await page.locator('button[type="submit"]').click();
    await start();
    release();
    await expect.poll(() => answered).toContain("/api/library/films");
    await stays();
    await mainNav(page).getByRole("link", { name: "Films" }).click();
    expect(await redirected()).toBe("/films");

    // a card that is pointed at
    await page.goto(`${base}/`);
    await start();
    const cards = page.locator('#main a[href^="/item/"]');
    const [first, second] = [
      ...new Set(
        await cards.evaluateAll((all) => all.map((a) => String((a as unknown as { pathname: string }).pathname))),
      ),
    ];
    const card = (href: string | null | undefined) => page.locator(`#main a[href="${href}"]`).first();
    await card(first).hover();
    await expect.poll(() => answered).toContain(`/api${first?.replace("item", "items")}`);
    await stays();

    // and one that is clicked while its answer is still on the way
    holdBack();
    await card(second).hover();
    await expect.poll(() => asked).toContain(`/api${second?.replace("item", "items")}`);
    await card(second).click();
    await page.waitForURL(`${base}${second}`);
    release();
    expect(await redirected()).toBe(second);
    await closeAll();
  });

  // Before, the card on the sign-in page stayed empty until it was loaded anew.
  it("shows the sign-in form when the session of an app that was opened with it ends", async () => {
    const { page } = await open();
    await page.goto(`${base}/`);
    await page.getByRole("button", { name: "Sign in" }).waitFor();
    await page.locator('input[name="username"]').fill(USERS.ada.name);
    await page.locator('input[name="password"]').fill(USERS.ada.password);
    await page.locator('button[type="submit"]').click();
    await page.getByRole("heading", { name: "Continue watching" }).waitFor();
    // opened again, still signed in: it has not asked for what the sign-in page shows
    await page.reload();
    await page.getByRole("heading", { name: "Continue watching" }).waitFor();
    await page.context().clearCookies();
    await mainNav(page).getByRole("link", { name: "Films" }).click();
    await page.waitForURL(/\/login/);
    await page.getByRole("button", { name: "Sign in" }).waitFor();
    await closeAll();
  });

  /** What the panel does for "Open" and "Watch now": a session for its user, traded for a code. */
  const codeForAda = async (): Promise<string> => {
    const auth = await jf.fetch("http://jellyfin.test/Users/AuthenticateByName", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ Username: USERS.ada.name, Pw: USERS.ada.password }),
    });
    const { AccessToken } = (await auth.json()) as { AccessToken: string };
    const issued = await internal("/internal/handoff", {
      method: "POST",
      body: JSON.stringify({ token: AccessToken, userId: USERS.ada.id, deviceId: "e2e-handoff-device" }),
    });
    expect(issued.status).toBe(200);
    return ((await issued.json()) as { code: string }).code;
  };

  const BEN_WITH_PIN = [{ userId: USERS.ben.id, name: "ben", lock: "pin", requests: true, keep: true }] as const;
  /** From the question who is watching to ben's own page. */
  const pickBen = async (page: Page) => {
    await page.getByRole("button", { name: "ben, with PIN" }).click();
    await page.getByLabel("PIN or password").fill(USERS.ben.password);
    await page.keyboard.press("Enter");
    await page.waitForURL(`${base}/`);
    await page.getByRole("button", { name: "Account of ben" }).waitFor();
  };

  it("somebody else is picked in another tab: the film of the one before ends, is not theirs, and every tab says who it is", async () => {
    await configure();
    try {
      const { page } = await signedIn();
      await configure({ profiles: [...BEN_WITH_PIN] });
      const list = await page.context().newPage();
      await list.goto(`${base}/films`);
      await list.getByRole("button", { name: "Account of ada" }).waitFor();
      await playFilm(page);
      await expect.poll(() => playedSeconds(page), { timeout: 5_000 }).toBeGreaterThan(1);
      const mark = jf.calls.length;

      const other = await page.context().newPage();
      await other.goto(`${base}/auth/handoff#code=${await codeForAda()}&who=1`);
      await pickBen(other);

      await page.waitForURL(`${base}/`);
      for (const tab of [page, list]) await tab.getByRole("button", { name: "Account of ben" }).waitFor();
      expect(new URL(list.url()).pathname).toBe("/films");
      await until(() => callsTo("/Videos/ActiveEncodings", mark).length > 0, "the transcode clean-up");
      const bens = jf.calls.slice(mark).filter((c) => {
        const token = /Token="([^"]+)"/.exec(c.headers.get("authorization") ?? "")?.[1];
        return token !== undefined && jf.tokens.get(token) === USERS.ben.id;
      });
      expect(bens.some((c) => c.path === "/Videos/ActiveEncodings")).toBe(true);
      expect(bens.filter((c) => c.path.startsWith("/Sessions/Playing"))).toEqual([]);
    } finally {
      await closeAll();
      await configure();
    }
  });

  it('"Watch now" still asks when the page is loaded anew meanwhile, and when the profiles cannot be asked for twice', async () => {
    await configure({ profiles: [...BEN_WITH_PIN] });
    try {
      const { page } = await open();
      const who = page.getByRole("heading", { name: "Who's watching?" });
      const code = await codeForAda();
      let asked = 0;
      await page.route("**/api/profiles", () => void asked++);
      await page.goto(`${base}/auth/handoff#code=${code}&who=1`);
      await expect.poll(() => asked).toBe(1);
      expect(page.url()).toBe(`${base}/auth/handoff?who=1`);
      await page.unroute("**/api/profiles");
      await page.reload();
      await who.waitFor();
      expect(await page.title()).toBe("Who's watching? · Loge");

      await page.route("**/api/profiles", async (route) => {
        if (++asked === 1) await route.continue();
        else await route.fulfill({ status: 502, json: { error: "upstream-error" } });
      });
      asked = 0;
      await page.goto("about:blank");
      await page.goto(`${base}/auth/handoff#code=${code}&who=1`);
      await who.waitFor();
      // whoever uses the keyboard, or hears the page, starts at its content
      await expect.poll(() => page.evaluate("document.activeElement?.id")).toBe("main");
      await expect.poll(() => asked).toBe(2);
      await page.waitForTimeout(300);
      await who.waitFor();

      // not their PIN after all: the keyboard goes on from where it was
      await page.getByRole("button", { name: "ben, with PIN" }).click();
      await page.getByLabel("PIN or password").waitFor();
      await page.getByRole("button", { name: "Other profile" }).click();
      const focused = () => page.evaluate("document.activeElement?.getAttribute('aria-label')");
      await expect.poll(focused).toBe("ben, with PIN");
    } finally {
      await closeAll();
      await configure();
    }
  });

  it("opens and signs in where a browser has no way to tell its other tabs", async () => {
    await configure();
    const { page } = await open();
    await page.addInitScript("delete window.BroadcastChannel");
    await signIn(page);
    await page.getByRole("button", { name: "Account of ada" }).waitFor();
    expect(await page.evaluate("typeof BroadcastChannel")).toBe("undefined");
    await closeAll();
  });

  it('"Watch now" asks who is watching, also when Loge\'s user is signed in, and signs in by itself without profiles', async () => {
    await configure();
    const { page } = await open();
    const who = page.getByRole("heading", { name: "Who's watching?" });
    const account = (name: string) => page.getByRole("button", { name: `Account of ${name}` });
    // nobody to pick: as "Open"
    await page.goto(`${base}/auth/handoff#code=${await codeForAda()}&who=1`);
    await page.waitForURL(`${base}/`);
    await account("ada").waitFor();
    await configure({ profiles: [...BEN_WITH_PIN] });
    try {
      const code = await codeForAda();
      const sent: string[] = [];
      page.on("request", (r) => r.url().endsWith("/api/auth/handoff") && sent.push(r.url()));
      await page.goto("about:blank");
      await page.goto(`${base}/auth/handoff#code=${code}&who=1`);
      await who.waitFor();
      expect(page.url()).not.toContain(code);
      await page.reload();
      await who.waitFor();
      // whoever does not pick anyone stays who they were
      await page.goto(`${base}/`);
      await account("ada").waitFor();
      await page.goBack();
      await who.waitFor();

      // a PIN is asked for as ever, and the page is ben's own
      await page.getByRole("button", { name: "ben, with PIN" }).click();
      await page.getByLabel("PIN or password").fill("0000");
      await page.getByRole("button", { name: "Open", exact: true }).click();
      await expect.poll(() => page.getByRole("alert").textContent()).toContain("That PIN isn't right.");
      await page.getByLabel("PIN or password").fill(USERS.ben.password);
      await page.keyboard.press("Enter");
      await page.waitForURL(`${base}/`);
      await account("ben").waitFor();
      expect(sent).toEqual([]);

      // back to Loge's user: with the login here, or by "Open" in the panel
      await page.goto("about:blank");
      await page.goto(`${base}/auth/handoff#code=${code}&who=1`);
      await page.getByRole("button", { name: "Sign in with a login" }).click();
      await page.locator('input[name="username"]').fill(USERS.ada.name);
      await page.locator('input[name="password"]').fill(USERS.ada.password);
      await page.locator('button[type="submit"]').click();
      await account("ada").waitFor();
      await page.goto("about:blank");
      await page.goto(`${base}/auth/handoff#code=${await codeForAda()}`);
      await page.waitForURL(`${base}/`);
      await account("ada").waitFor();
    } finally {
      await closeAll();
      await configure();
    }
  });

  it("a hand-off code from the controller signs in once, and leaves no code in the address", async () => {
    const code = await codeForAda();

    const first = await open();
    await first.page.goto(`${base}/auth/handoff#code=${code}`);
    await first.page.waitForURL(`${base}/`);
    await first.page.getByRole("heading", { name: "Continue watching" }).waitFor();
    expect(first.page.url()).toBe(`${base}/`);
    expect(first.urls.some((u) => u.includes(code))).toBe(false);

    const again = await open();
    await again.page.goto(`${base}/auth/handoff#code=${code}`);
    await again.page.getByRole("heading", { name: "This sign-in link has expired or was already used." }).waitFor();
    expect(again.page.url()).toBe(`${base}/auth/handoff`);
    await closeAll();
  });

  it("follows a German browser, and keeps a switch to English from the user menu across a reload", async () => {
    const { page } = await open({ locale: "de-DE" });
    await page.goto(`${base}/login`);
    await page.getByRole("button", { name: "Anmelden" }).waitFor();
    await page.getByLabel("Benutzername").fill(USERS.ada.name);
    await page.locator('input[name="password"]').fill(USERS.ada.password);
    await page.getByRole("button", { name: "Anmelden" }).click();
    await page.waitForURL(`${base}/`);
    await page.getByRole("heading", { name: "Weiterschauen" }).waitFor();
    await mainNav(page).getByRole("link", { name: "Filme" }).waitFor();

    await page.getByRole("button", { name: "Konto von ada" }).click();
    await page.getByRole("menuitemradio", { name: "English" }).click();
    await mainNav(page).getByRole("link", { name: "Films" }).waitFor();
    await page.keyboard.press("Escape");
    await page.reload();
    await page.getByRole("heading", { name: "Continue watching" }).waitFor();
    await mainNav(page).getByRole("link", { name: "Films" }).waitFor();
    expect(await page.evaluate("localStorage.getItem('loge-player-ui-language')")).toBe("en");
    await closeAll();
  });

  it("opens as always from the code in the panel, read with a phone's camera", async () => {
    const { page, urls } = await open();
    await page.goto(`${base}/#loge=1&id=${"9f2c".repeat(8)}&at=https://loge-test.tail1234.ts.net:7443`);
    await page.locator('input[name="password"]').fill(USERS.ada.password);
    await page.locator('input[name="username"]').fill(USERS.ada.name);
    await page.locator('button[type="submit"]').click();
    await page.getByRole("heading", { name: "Continue watching" }).waitFor();
    expect(urls.filter((u) => new URL(u).origin !== base && !u.startsWith("data:"))).toEqual([]);
    await closeAll();
  });

  it("shows Requests only with the feature requests, listing the user's own requests from Seerr", async () => {
    await configure({ features: ["films", "series", "streaming", "keep"] });
    const without = await signedIn("ben");
    await mainNav(without.page).getByRole("link", { name: "Films" }).waitFor();
    expect(await without.page.getByRole("link", { name: "Requests" }).count()).toBe(0);
    await closeAll();

    await configure({ features: ALL });
    const withRequests = await signedIn("ben");
    await mainNav(withRequests.page).getByRole("link", { name: "Requests" }).click();
    await withRequests.page.getByRole("heading", { name: "Requests", level: 1 }).waitFor();
    await withRequests.page.getByRole("listitem").filter({ hasText: "Invented Request" }).waitFor();
    await withRequests.page.getByText("Waiting for approval").waitFor();
    expect(seerr.calls.some((c) => c.path === "/api/v1/request" && c.apiUser === "1")).toBe(true);
    await closeAll();
  });

  it("fills an empty start page with popular titles, opens one, and suggests from what was watched", async () => {
    const remote = (id: number, tmdb: number, Name: string, over = {}) => ({
      ...{ Id: hex(id), Name, Type: "Movie", LocationType: "Remote", CommunityRating: 8, Genres: ["Drama"] },
      ...{ ImageTags: { Primary: "tagremote1" }, ProviderIds: { Tmdb: String(tmdb) }, ...over },
    });
    jf.state.empty = true;
    jf.state.catalogue = [
      remote(0x701, 3001, "Popular Film 1", { People: [{ Id: hex(0x702), Name: "Dir", Type: "Director" }] }),
      remote(0x703, 7003, "By The Same Director"),
    ];
    await configure({ features: ["films", "series", "streaming"], seerr: null, catalog: CATALOG_URL });
    try {
      const { page, urls } = await signedIn();
      const row = (name: string) => page.getByRole("region", { name });
      await row("Popular films").getByRole("link").first().waitFor();
      expect(await row("Popular films").getByRole("link").count()).toBe(12);
      expect(await row("Popular series").getByRole("link").count()).toBe(6);
      expect(await page.getByRole("heading", { name: "Nothing here yet" }).count()).toBe(0);
      await expect.poll(() => urls.some((u) => u.startsWith(`${base}/api/suggestions/image/`))).toBe(true);
      expect(urls.filter((u) => !u.startsWith(base) && !u.startsWith("data:"))).toEqual([]);

      await row("Popular films").getByRole("link", { name: "Popular Film 1", exact: false }).first().click();
      await page.getByRole("heading", { name: "Popular Film 1", level: 1 }).waitFor();
      // the title's own page shows the same heading until Jellyfin has named the item
      await page.waitForURL(`${base}/item/${hex(0x701)}`);
      // More like it from the whole catalogue, not only from the library.
      await row("More like this").getByRole("link", { name: "By The Same Director" }).waitFor();
      await page.getByRole("button", { name: "Back" }).click();
      await row("Popular films").waitFor();

      // Who stays on a stream's page has it looked into before "Play".
      const warmed = page.waitForRequest((r) => r.url().endsWith(`/api/items/${IDS.streamFilm}/warm`));
      await page.goto(`${base}/item/${IDS.streamFilm}`);
      expect((await warmed).postDataJSON()).toEqual({ mediaSourceId: IDS.streamSource, wait: true });
      await page.goto(`${base}/`);

      // While Jellyfin looks for a title, its page already says which one it is.
      let answer: () => void = () => undefined;
      const held = new Promise<void>((r) => {
        answer = r;
      });
      await page.route("**/api/suggestions/open/film/3003", async (route) => {
        await held;
        await route.continue();
      });
      // Pointing at it searches already; the click then waits for the same answer.
      const third = row("Popular films").getByRole("link", { name: "Popular Film 3" });
      const ahead = page.waitForRequest("**/api/suggestions/open/film/3003");
      await third.hover();
      await ahead;
      await third.click();
      await page.getByRole("heading", { name: "Popular Film 3", level: 1 }).waitFor();
      await page.getByRole("button", { name: "Back" }).click();
      answer();
      await row("Popular films").waitFor();

      // Opened directly there is no page before: Back leads to the start page.
      const direct = await page.context().newPage();
      await direct.goto(`${base}/item/${hex(0x701)}`);
      await direct.getByRole("button", { name: "Back" }).click();
      await direct.waitForURL(`${base}/`);
      await direct.close();

      // Jellyfin has no item for this one: said in a sentence, and it is not suggested again.
      await row("Popular films").getByRole("link", { name: "Popular Film 2" }).click();
      await page.getByText("This title can't be played yet.").waitFor();

      jf.state.watched.set("ada", [hex(0x701)]);
      await page.goto(`${base}/`);
      const because = row("Because you watched Popular Film 1");
      // by its address: the catalogue has been asked for its name by now
      await because.locator('a[href="/title/film/7003"]').waitFor();
      expect(await page.getByRole("link", { name: /^Popular Film [12]\b(?!\d)/ }).count()).toBe(0);
    } finally {
      jf.state.watched.clear();
      jf.state.catalogue = [];
      jf.state.empty = false;
      await closeAll();
      await configure({ features: ALL });
    }
  });

  it("never waits for suggestions, and says nothing when they fail", async () => {
    await configure({ features: ["films", "series", "streaming"], seerr: null, catalog: CATALOG_URL });
    try {
      const { page } = await open();
      let answer: () => void = () => undefined;
      const held = new Promise<void>((r) => {
        answer = r;
      });
      await page.route("**/api/suggestions", async (route) => {
        await held;
        await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"unavailable"}' });
      });
      await signIn(page);
      await page.getByRole("heading", { name: "New films" }).waitFor();
      answer();
      await page.waitForTimeout(300);
      expect(await page.getByRole("heading", { name: "Popular films" }).count()).toBe(0);
      expect(await page.getByText("isn't available").count()).toBe(0);
      expect(await page.getByRole("alert").count()).toBe(0);

      // With nothing in the library either, the page says what to do.
      jf.state.empty = true;
      await page.reload();
      await page.getByRole("heading", { name: "Nothing here yet" }).waitFor();
    } finally {
      jf.state.empty = false;
      await closeAll();
      await configure({ features: ALL });
    }
  });

  it("offers to ask for a popular title where it can't be played", async () => {
    await configure({ features: ["films", "series", "requests"] });
    try {
      const { page } = await signedIn("ben");
      const film = page.getByRole("region", { name: "Popular films" }).getByRole("listitem").first();
      await film.getByRole("button", { name: "Request" }).click();
      await film.getByText("Requested").waitFor();
      expect(
        seerr.calls.some((c) => c.method === "POST" && c.path === "/api/v1/request" && c.body.includes("6001")),
      ).toBe(true);
    } finally {
      await closeAll();
      await configure({ features: ALL });
    }
  });

  it("puts the navigation into a bottom tab bar on a 390 px phone", async () => {
    const { page } = await signedIn("ada", { viewport: { width: 390, height: 844 }, hasTouch: true });
    const tabs = page.locator("nav.lg-tabbar");
    await tabs.getByRole("link", { name: "Films" }).waitFor();
    expect(await tabs.isVisible()).toBe(true);
    expect(await mainNav(page).isVisible()).toBe(false);
    const box = await tabs.boundingBox();
    expect(box && box.y + box.height).toBeGreaterThan(844 - 120);
    await closeAll();
  });

  describe("the watch history", () => {
    const MIN = 60_000;
    /** `ago`: minutes */
    const played = (user: keyof typeof USERS, ago: number, name: string, over: Record<string, unknown> = {}) => ({
      ...{ userId: USERS[user].id, itemId: hex(0xf000 + ago), start: Date.now() - ago * MIN, exact: true },
      ...{ end: Date.now() - (ago - 5) * MIN, finished: true, progress: null },
      title: { kind: "Movie", name, year: 2001, seriesName: null, season: null, episode: null },
      ...over,
    });
    const bring = async (plays: unknown[]) => {
      const users = Object.values(USERS).map(({ id, name }) => ({ id, name }));
      for (let i = 0; i < plays.length; i += 50) {
        const body = JSON.stringify({ users, plays: plays.slice(i, i + 50), until: null });
        expect((await internal("/internal/history", { method: "POST", body })).status).toBe(200);
      }
    };
    const entries = (page: Page) => page.locator("#main li");
    const DAYS = 24 * 60;

    beforeAll(async () => {
      await configure();
      await bring([
        played("ada", 2 * DAYS, "Invented Film", { itemId: IDS.film }),
        played("ben", 3 * DAYS, "Pilot", {
          ...{ finished: false, progress: 0.42 },
          title: { kind: "Episode", name: "Pilot", year: 2020, seriesName: "Invented Series", season: 1, episode: 2 },
        }),
        played("ben", 40 * DAYS, "Old Film", { exact: false }),
        ...Array.from({ length: 60 }, (_, i) => played("ben", (41 + i) * DAYS, `Film ${i}`)),
      ]);
    });

    it("an administrator sees the household, one person of it, and the older ones by scrolling", async () => {
      const { page } = await signedIn("ben");
      const recent = page.locator("section", { has: page.getByRole("heading", { name: "Recently watched" }) });
      await recent.getByRole("link", { name: /All/ }).click();
      await page.getByRole("heading", { name: "Watch history", level: 1 }).waitFor();
      await expect.poll(() => entries(page).count()).toBe(40);
      const [first, second, third] = await entries(page).allTextContents();
      expect(first).toMatch(/^.*ada watched Invented Film at \d+:\d\d [AP]M2001Watched to the end$/);
      expect(second).toMatch(/You watched Invented Series at .*S1 · E2 · Pilot.*Watched up to 42 %$/);
      // a day only, and no word of a time
      expect(third).toMatch(/You watched Old Film2001Time not known · Watched to the end$/);

      await page.evaluate("scrollTo(0, document.body.scrollHeight)");
      await expect.poll(() => entries(page).count()).toBe(63);

      await page.getByRole("button", { name: "ada" }).click();
      await expect.poll(() => entries(page).count()).toBe(1);
      expect(page.url()).toContain(`person=${USERS.ada.id}`);
      await page.reload();
      await expect.poll(() => entries(page).count()).toBe(1);
      expect(await page.getByRole("button", { name: "ada" }).getAttribute("aria-pressed")).toBe("true");
      await entries(page).getByRole("link").focus();
      await page.keyboard.press("Enter");
      await page.getByRole("heading", { name: "Invented Film", level: 1 }).waitFor();
      await closeAll();
    });

    it("a member sees their own on a phone, in German, and can delete it", async () => {
      const phone = { locale: "de-CH", viewport: { width: 390, height: 844 }, hasTouch: true };
      const { page } = await signedIn("ada", phone);
      await page.getByRole("button", { name: /ada/ }).click();
      await page.getByRole("menuitem", { name: "Verlauf" }).click();
      await page.getByRole("heading", { name: "Verlauf", level: 1 }).waitFor();
      await expect.poll(() => entries(page).count()).toBe(1);
      expect(await entries(page).textContent()).toMatch(/Du hast um \d\d:\d\d Invented Film geschaut/);
      expect(await page.locator("#main").textContent()).not.toMatch(/ben|Invented Series/);
      expect(await page.evaluate("document.documentElement.scrollWidth - innerWidth")).toBe(0);
      // a link to somebody else's opens one's own
      await page.goto(`${base}/history?person=${USERS.ben.id}`);
      await expect.poll(() => entries(page).count()).toBe(1);
      expect(await entries(page).textContent()).toContain("Invented Film");

      await page.getByRole("button", { name: "Meinen Verlauf löschen" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Abbrechen" }).click();
      expect(await entries(page).count()).toBe(1);
      await page.getByRole("button", { name: "Meinen Verlauf löschen" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Löschen" }).click();
      await page.getByRole("heading", { name: "Noch nichts geschaut" }).waitFor();
      expect(player.services.history.page(USERS.ada.id, null, 10).views).toEqual([]);
      expect(player.services.history.page(USERS.ben.id, null, 1).views).toHaveLength(1);
      await closeAll();
    });
  });

  it("sends security headers with the page and keeps /internal off the public listener", async () => {
    const page = await fetch(`${base}/`);
    expect(page.headers.get("content-type")).toMatch(/^text\/html/);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    await page.body?.cancel();

    for (const init of [{}, { headers: { Authorization: `Bearer ${TOKEN}` } }]) {
      const res = await fetch(`${base}/internal/config`, init);
      expect(res.status).toBe(404);
      await res.body?.cancel();
    }
    expect(logLines.join("\n")).not.toContain(TOKEN);
  });
});
