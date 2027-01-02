// Loge Desktop's pages in a real browser: from the launcher's ticket through the wizard to Loge's player and back, and
// "Quit". The panel and the player are the real ones; Jellyfin is a small server that has the bundle's sign-in page (and a
// simulated API behind the player), and the engine is replaced.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";
import { chromium, type Page } from "playwright";
import { afterAll, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { DESKTOP_USER, ensureConfig } from "../src/desktop/config.ts";
import { NO_DOCKER } from "../src/desktop/host.ts";
import { buildOpen, signinFiles } from "../src/desktop/open.ts";
import { peerUser } from "../src/desktop/proc.ts";
import { createSessions } from "../src/desktop/session.ts";
import type { NativeHost, NativeService, UpdateInfo } from "../src/native.ts";
import { createApp } from "../src/panel/server.ts";
import type { JellyfinSession } from "../src/panel/sso.ts";
import { createPlayer } from "../src/player/server.ts";
import { cookieTag } from "../src/player/session.ts";
import { closeBrowser } from "./close-browser.ts";
import { fakeJellyfin, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

vi.mock("../src/wire/aiostreams.ts", async (original) => ({
  ...(await original<typeof import("../src/wire/aiostreams.ts")>()),
  catalog: async () => ({
    services: { torbox: { name: "Fixture provider", credentials: [{ id: "apiKey" }] } },
    presets: [
      {
        ID: "fixture",
        NAME: "Fixture stream",
        SUPPORTED_RESOURCES: ["stream"],
        SUPPORTED_SERVICES: [],
        SUPPORTED_STREAM_TYPES: ["http"],
      },
    ],
  }),
}));

/** What the Mac's window adds to every page (scripts/desktop/files/macos/Loge.m), and what it is told. */
const asMac = () => {
  const g = globalThis as unknown as Record<string, unknown> & {
    document: { documentElement: { dataset: Record<string, string> } | null };
    MutationObserver: new (f: () => void) => { observe(n: unknown, o: object): void; disconnect(): void };
  };
  const told: string[] = [];
  g.told = told;
  g.webkit = { messageHandlers: { loge: { postMessage: (m: string) => told.push(m) } } };
  const o = new g.MutationObserver(() => {
    if (!g.document.documentElement) return;
    g.document.documentElement.dataset.window = "mac";
    o.disconnect();
  });
  o.observe(g.document, { childList: true });
};

/** The window's three buttons take the first 78 points; nothing of the bar may lie there or outside the page. */
async function barFits(page: Page, left: number) {
  const width = page.viewportSize()?.width ?? 0;
  const bar = page.locator("header :is(a, button, .logo):visible");
  await expect.poll(() => bar.count()).toBeGreaterThan(2);
  const boxes = await bar.evaluateAll((all) =>
    all.map((e) => {
      const b = (e as unknown as { getBoundingClientRect(): { left: number; right: number } }).getBoundingClientRect();
      return { left: b.left, right: b.right };
    }),
  );
  for (const b of boxes) {
    expect(b.left).toBeGreaterThanOrEqual(left);
    expect(b.right).toBeLessThanOrEqual(width);
  }
  const sorted = boxes.sort((a, b) => a.left - b.left);
  for (const [i, b] of sorted.entries()) {
    const next = sorted[i + 1];
    if (next) expect(next.left).toBeGreaterThanOrEqual(b.right - 1);
  }
}

// One Loge for all of the tests, which build on each other: the first one sets it up.
const dir = mkdtempSync(join(tmpdir(), "loge-desktop-e2e-"));
let jellyfinUp = false;
const jellyfin = createServer((req, res) => {
  const file = signinFiles[(req.url ?? "").replace("/web/", "")];
  res.writeHead(200, { "Content-Type": req.url?.endsWith(".js") ? "text/javascript" : "text/html" });
  res.end(file ?? (req.url === "/health" ? "Healthy" : "<title>Player</title>"));
}).listen(0, "127.0.0.1");
await once(jellyfin, "listening");
// the panel's address is part of what it is built with
let app: Hono | undefined;
const server = serve({ fetch: (r, env) => (app as Hono).fetch(r, env), port: 0, hostname: "127.0.0.1" });
await once(server, "listening");
const ports = { panel: (server.address() as AddressInfo).port, jellyfin: (jellyfin.address() as AddressInfo).port };
const url = `http://127.0.0.1:${ports.panel}`;
const service = (id: string, port: number): NativeService => ({
  id,
  plugin: id === "jellyfin" ? "core" : "streaming",
  state: jellyfinUp ? "running" : "starting",
  status: "",
  version: "1",
  port,
  health: "/health",
});
const session: JellyfinSession = {
  serverId: "fixture",
  serverName: "Fixture",
  userId: "u",
  accessToken: "fixture-token",
};
// the player, as `loge player` runs it here, with one account
const jf = fakeJellyfin();
let front: ReturnType<typeof createPlayer>["app"] | undefined;
const playerServer = serve({
  fetch: (r, env) => (front as NonNullable<typeof front>).fetch(r, env),
  port: 0,
  hostname: "127.0.0.1",
});
await once(playerServer, "listening");
const playerUrl = `http://127.0.0.1:${(playerServer.address() as AddressInfo).port}`;
const playerApp = createPlayer({
  dataDir: join(dir, "player"),
  token: TOKEN,
  desktop: { panel: url, hosts: [new URL(playerUrl).host] },
  fetch: ((input, init) => jf.app.fetch(new Request(input, init))) as typeof fetch,
  failureDelayMs: 0,
  logSink: () => {},
});
front = playerApp.app;
playerApp.settings.save(testSettings({ seerr: null, features: ["films", "series", "streaming"] }));
let codes = 0;
const cookieName = `loge-player${cookieTag(TOKEN)}`;
const watch: NativeHost["watch"] = async (_user, cookies) => {
  if (!jellyfinUp) return { waits: "Jellyfin is starting" };
  if (cookies[cookieName]) {
    const me = await fetch(`${playerUrl}/api/auth/me`, {
      headers: { Cookie: `${cookieName}=${cookies[cookieName]}` },
    });
    if (me.status === 200) return { url: `${playerUrl}/` };
  }
  codes++;
  const auth = await jf.fetch("http://jellyfin.test/Users/AuthenticateByName", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ Username: USERS.ada.name, Pw: USERS.ada.password }),
  });
  const { AccessToken } = (await auth.json()) as { AccessToken: string };
  const r = await playerApp.internal.request("http://127.0.0.1/internal/handoff", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ token: AccessToken, userId: USERS.ada.id, deviceId: `e2e-device-${codes}-00000000` }),
  });
  const { code } = (await r.json()) as { code: string };
  return { url: `${playerUrl}/auth/handoff#code=${code}` };
};
const quit = vi.fn();
// Loge's own updates: what the page shows and asks for; src/desktop/update has its own tests
let update: UpdateInfo = {
  version: "0.2.2",
  channel: "stable",
  auto: true,
  trusted: true,
  page: "https://example.org/releases",
  checked: "2026-01-02T03:04:05.000Z",
  phase: "current",
};
const set = (u: Partial<UpdateInfo>) => {
  update = { ...update, ...u };
};
const offer = {
  version: "0.3.0",
  channel: "stable" as const,
  created: "2026-01-02T03:04:05.000Z",
  changes: "## New\n\n- A **better** start page\n- <script>alert(1)</script>\n",
  page: "https://example.org/releases/tag/v0.3.0",
  size: 250_000_000,
};
const reopen = vi.fn();
const updates = {
  info: () => update,
  check: vi.fn(async () => set({ phase: "offered", offer })),
  set: vi.fn((s: object) => set(s)),
  download: vi.fn(async () => set({ phase: "downloading", progress: { done: 100_000_000, total: 250_000_000 } })),
  cancel: vi.fn(() => set({ phase: "offered", progress: undefined })),
  approve: vi.fn((_reopen: boolean) => set({ phase: "agreed" })),
  back: vi.fn((_reopen: boolean) => {}),
  later: vi.fn(() => set({ phase: "ready" })),
  dismiss: vi.fn(() => set({ last: undefined })),
};
const run = vi.fn(async () => ({
  changed: 0,
  failed: 0,
  seconds: 1,
  results: [
    { service: "jellyfin", step: "health", status: "ok" as const },
    { service: "aiostreams", step: "health", status: "ok" as const },
  ],
}));
let sessions: ReturnType<typeof createSessions> | undefined;
ensureConfig(dir);
const made = await createApp(dir, NO_DOCKER, {
  desktop: {
    native: (auth, store) => {
      sessions = createSessions({ auth, store, user: DESKTOP_USER });
      return {
        run,
        quit,
        reopen,
        updates,
        watch,
        redeem: sessions.redeem,
        ctx: async () => ({}),
        ready: async () => {},
        list: () => [service("jellyfin", ports.jellyfin), service("aiostreams", ports.jellyfin)],
        logs: () => "fixture log",
        restart: async () => {},
        jellyfinSession: async () => session,
      } as unknown as NativeHost;
    },
    open: (auth, native, config) => buildOpen({ auth, native, config, ports }),
    hosts: [`127.0.0.1:${ports.panel}`],
    id: "e2e",
    sameUser: (port) => peerUser(port, ports.panel) === userInfo().uid,
  },
});
app = made.app as unknown as Hono;
await sessions?.ensureAccount(`127.0.0.1:${ports.panel}`);
const browser = await chromium.launch();
const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
page.setDefaultTimeout(8000);
const mode = page.locator("#mode");
const ticket = sessions?.issue();
const errors: string[] = [];
const apiErrors: string[] = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("response", (r) => {
  const { origin, pathname: path } = new URL(r.url());
  if (origin === url && path.startsWith("/api/") && r.status() >= 400) apiErrors.push(`${r.status()} ${path}`);
});
afterAll(async () => {
  await closeBrowser(browser);
  server.close();
  jellyfin.close();
  playerServer.close();
  rmSync(dir, { recursive: true, force: true });
});

it("sets up and opens the player signed in", async () => {
  // a bookmark without the launcher: no password form, but the way in
  await page.goto(url);
  await page.getByText("Open Loge from your applications").waitFor();
  expect(await page.locator('input[type="password"]').count()).toBe(0);

  await page.goto(`${url}/open#ticket=${ticket}`);
  await page.waitForURL("**/start");
  expect(page.url()).not.toContain("ticket");
  // only what a laptop has a use for
  await page.locator("#kinds .tile").first().waitFor();
  expect(await page.locator("#kinds .tile").count()).toBe(3);
  expect(await page.locator('input[name="mode"]').count()).toBe(0);
  const next = async (path: string, selector = "#save") => {
    await page.locator(selector).click();
    await page.waitForURL(`**/${path}`);
  };
  await next("language");
  await next("sources");
  // a newcomer without an account finds the way to one, and can look around without it
  await page.getByRole("radiogroup", { name: "What should Loge stream from?" }).waitFor();
  expect(await page.locator("#save").isDisabled()).toBe(true);
  await page.locator('input[name="hasdebrid"][value="new"]').check();
  await page.locator("#debridsteps").waitFor();
  await page.getByText("No debrid account", { exact: true }).click();
  expect(await page.locator("#debridsteps").count()).toBe(0);
  await page.locator("#addons input").first().waitFor();
  expect(await page.locator("#addons input:checked").count()).toBe(0);
  expect(await page.locator("#save").isDisabled()).toBe(true);
  // Sources applies on its own page
  await page.locator("#nosource").click();
  await page.locator("#run-card #next").waitFor();
  expect(await page.getByText(/container|docker|image|this server/i).count()).toBe(0);
  await next("test", "#next");
  await page.locator("#run").click();
  // no source yet: said, not failed, and the setup is finished
  await page.getByText(/tested once you have picked a stream add-on/).waitFor();
  // for other devices at home, which cannot reach a Loge that listens on this computer only
  expect(await page.locator("#watch-on-tv").count()).toBe(0);
  await next("services", "#next");
  expect(run).toHaveBeenCalledTimes(2);
  expect(made.store.get("panel.setupDone")).toBe(true);
  expect(loadConfig(join(dir, "loge.yaml")).mode).toBe("streaming");

  // on to Loge's player, in this tab; the page says what it waits for until it is up
  expect(await page.getByRole("button", { name: "Sign out" }).count()).toBe(0);
  expect(await mode.locator("[aria-current]").textContent()).toBe("Settings");
  await mode.getByText("Watch").click();
  await page.getByText("Jellyfin is starting").waitFor();
  jellyfinUp = true;
  await page.waitForURL(`${playerUrl}/`);
  await page.getByRole("heading", { name: "Continue watching" }).waitFor();
  expect(await mode.locator("[aria-current]").textContent()).toBe("Watch");
  // one account, no passwords, no requests: none of it is offered
  expect(await page.getByRole("link", { name: "Requests" }).count()).toBe(0);
  await page.locator("header button").last().click();
  await page.getByRole("menuitemradio", { name: "Deutsch" }).waitFor();
  expect(await page.getByRole("menuitem", { name: /sign out|switch/i }).count()).toBe(0);
  await page.keyboard.press("Escape");
  // and back
  await mode.getByText("Settings").click();
  await page.waitForURL("**/services");
  // the session lasts: no new one, which Jellyfin would list as another device
  await mode.getByText("Watch").click();
  await page.waitForURL(`${playerUrl}/`);
  expect(codes).toBe(1);
  // without a session the player gets a new one by itself, and goes back to where it was. Off the player's page first: one
  // that is open when the session ends signs in again too, from its own address, and either of the two may come out on top
  await mode.getByText("Settings").click();
  await page.waitForURL("**/services");
  await context.clearCookies({ name: cookieName });
  await page.goto(`${playerUrl}/films`);
  // this came with a link, for all the panel knows: a browser asks first
  await page.locator("#go-watch").click();
  await page.waitForURL(`${playerUrl}/films`);
  expect(codes).toBe(2);
  await page.goto(`${url}/services`);

  // Jellyfin's own pages stay within reach
  const [own] = await Promise.all([
    context.waitForEvent("page"),
    page.locator('a[href="/api/open/jellyfin"]').first().click(),
  ]);
  own.setDefaultTimeout(8000);
  await own.waitForURL(`http://127.0.0.1:${ports.jellyfin}/web/**`);
  await own.waitForFunction("document.title === 'Player'");
  expect(await own.evaluate<string>("localStorage.getItem('jellyfin_credentials')")).toContain("fixture-token");
  expect(own.url()).not.toContain("code=");
  await own.close();

  // the pages of the server edition are not linked
  for (const p of ["/updates", "/storage", "/access", "/doctor"])
    expect(await page.locator(`a[href="${p}"]`).count()).toBe(0);

  expect(apiErrors).toEqual([]);
  expect(errors).toEqual([]);
});

it("goes on to the player when the setup ends", async () => {
  made.store.set("panel.setupDone", false);
  const passed = { id: "r", kind: "test", at: "2026-01-02T03:04:05Z", seconds: 1, changed: 0, failed: 0, results: [] };
  // the panel's alone: the player has an /api/config of its own, which its page asks for as soon as it opens (#242)
  await page.route(`${url}/api/run`, (r) => r.fulfill({ json: { running: null, id: null, last: passed } }));
  await page.route(`${url}/api/config`, async (r) => {
    const json = await (await r.fetch()).json();
    json.config.sources = { indexers: [], streamAddons: ["fixture"] };
    await r.fulfill({ json });
  });
  await page.goto(`${url}/test`);
  await page.locator("#next").click();
  await page.waitForURL(`${playerUrl}/`);
  expect(made.store.get("panel.setupDone")).toBe(true);
  await page.unroute(`${url}/api/run`);
  await page.unroute(`${url}/api/config`);
  await page.goto(`${url}/services`);
  expect(errors).toEqual([]);
});

it("updates itself: from the check over the download to the restart, and back", async () => {
  page.on("dialog", (d) => d.accept());
  await page.locator("#main-nav").getByRole("link", { name: "Updates" }).click();
  await page.waitForURL("**/loge-update");
  await page.getByText("Loge is up to date.").waitFor();
  // a release published without its update signature: said, and nothing to do
  set({ unsigned: "0.3.1" });
  await page.reload();
  await page.getByText("Loge 0.3.1 was published without its signature").waitFor();
  expect(await page.locator("#unsigned").textContent()).toContain("it stays at 0.2.2");
  set({ unsigned: undefined });
  await page.reload();
  await page.getByText("Loge is up to date.").waitFor();
  expect(await page.locator("#unsigned").count()).toBe(0);
  await page.locator("#check").click();
  await page.getByRole("heading", { name: "Loge 0.3.0 is available" }).waitFor();
  set({ unsigned: "0.3.1" });
  await page.reload();
  await page.getByText("Loge 0.3.1 is out too, but without its signature").waitFor();
  set({ unsigned: undefined });
  expect(await page.locator("#changes li").allTextContents()).toEqual([
    "A better start page",
    "<script>alert(1)</script>",
  ]);
  await page.locator("#main-nav .news").waitFor();
  await page.locator("#download").click();
  await page.getByText("100 MB of 250 MB").waitFor();
  await page.locator("#cancel").click();
  await page.locator("#download").waitFor();
  set({ phase: "ready" });
  await page.reload();
  await page.locator("#install-next").waitFor();
  // a check that finds something else to download. The button shows that its answer is here: it was not there before
  expect(await page.locator("#download").count()).toBe(0);
  await page.locator("#check").click();
  await page.locator("#download").waitFor();
  set({ phase: "ready" });
  await page.reload();
  await page.locator("#install-next").click();
  await page.getByText("It is installed when you open Loge the next time.").waitFor();
  expect(updates.approve).toHaveBeenLastCalledWith(false);
  expect(reopen).not.toHaveBeenCalled();
  await page.locator("#later").click();
  await page.locator("#install-next").waitFor();
  await page.locator('input[name="channel"][value="beta"]').click();
  await expect.poll(() => update.channel).toBe("beta");
  await page.locator("#auto").click();
  await expect.poll(() => update.auto).toBe(false);
  await expect.poll(() => page.locator('input[name="channel"][value="beta"]').isChecked()).toBe(true);
  // the way to the player tells it: a dot at "Settings" there
  await mode.getByText("Watch").click();
  await page.waitForURL(`${playerUrl}/`);
  await mode.locator(".lg-news").waitFor();
  await page.goto(`${url}/loge-update`);
  await page.locator("#install-now").click();
  await page.locator("#leaving").waitFor();
  // in a browser no window starts Loge again
  await vi.waitFor(() => expect(reopen).toHaveBeenCalledWith(false));
  // back as the new version, which was taken for good; the way back is there
  set({
    version: "0.3.0",
    phase: "current",
    offer: undefined,
    last: { kind: "update", from: "0.2.2", to: "0.3.0", at: "2026-01-02T03:04:05.000Z", result: "done" },
    back: { version: "0.2.2", until: "2026-01-09T03:04:05.000Z" },
  });
  await page.getByText("Loge was updated from 0.2.2 to 0.3.0").waitFor();
  await page.locator("#last-result button").click();
  await expect.poll(() => page.locator("#last-result").count()).toBe(0);
  await page.locator("#back").click();
  await vi.waitFor(() => expect(updates.back).toHaveBeenCalledWith(false));
  set({
    version: "0.2.2",
    back: undefined,
    last: { kind: "update", from: "0.2.2", to: "0.3.0", at: "", result: "reverted", reason: "it did not start" },
  });
  await page.getByText("Loge 0.3.0 did not work here (it did not start). Loge 0.2.2 is back").waitFor();
  set({ last: undefined, trusted: false });
  await page.reload();
  await page.locator("#untrusted").waitFor();
  expect(await page.locator("#check").count()).toBe(0);
  expect(apiErrors).toEqual([]);
  expect(errors).toEqual([]);
});

it("quits", async () => {
  await page.clock.install();
  await page.goto(`${url}/services`);
  await page.locator("#svc-stats").waitFor();
  await page.locator(".logs-btn").first().click();
  await page.locator("#logtext").waitFor();
  await page.locator("#quit").click();
  await page.getByRole("heading", { name: "Loge has stopped" }).waitFor();
  await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  // from here on nobody answers: the page says that Loge has stopped and nothing else, and asks no more
  const asked: string[] = [];
  const note = (r: { url(): string }) => void asked.push(new URL(r.url()).pathname);
  page.on("request", note);
  await page.route("**/api/**", (r) => r.abort());
  await page.clock.runFor(200_000);
  expect(asked).toEqual([]);
  expect(await page.locator("#svc-stats, .services, #apps-login, #jobs, #main-nav, #mode, .notice.error").count()).toBe(
    0,
  );
  expect(await page.getByText(/running|error|fetch/i).count()).toBe(0);
  page.off("request", note);
  await page.unroute("**/api/**");
  expect(apiErrors).toEqual([]);
  expect(errors).toEqual([]);
});

// Loge's own window (it names itself in the user agent)
const windowAgent = async () => `${await page.evaluate(() => navigator.userAgent)} LogeDesktop/0.2.2`;

it("in its own window goes on to the player by itself, and has no Quit, which is closing the window there", async () => {
  const ua = await windowAgent();
  const win = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 800 }, userAgent: ua });
  const w = await win.newPage();
  w.setDefaultTimeout(8000);
  w.on("pageerror", (e) => errors.push(e.message));
  await w.goto(`${url}/open#ticket=${sessions?.issue()}&to=watch`);
  await w.waitForURL(`${playerUrl}/`);
  // the keys the Mac has in its menu
  await w.getByRole("heading", { name: "Continue watching" }).waitFor();
  await w.keyboard.press("Control+Comma");
  await w.waitForURL("**/services");
  await w.locator("#services").or(w.locator("main h1")).first().waitFor();
  expect(await w.locator("#quit").count()).toBe(0);
  await w.keyboard.press("Control+1");
  await w.waitForURL(`${playerUrl}/`);
  // a lost session: signed in again without a question (off the player's page first, as above)
  await w.keyboard.press("Control+Comma");
  await w.waitForURL("**/services");
  await win.clearCookies({ name: cookieName });
  await w.goto(`${playerUrl}/series`);
  await w.getByText("Invented Series").first().waitFor();
  expect(w.url()).toBe(`${playerUrl}/series`);
  // the window's menu: signed in already, without a ticket
  await w.goto(`${url}/open#to=watch`);
  await w.waitForURL(`${playerUrl}/`);
  expect(win.pages()).toHaveLength(1);
  // a new version did not work, and the one before it came back by itself: said once, when the window opens (#84)
  updates.dismiss.mockClear();
  set({
    last: {
      kind: "update",
      from: "0.2.2",
      to: "0.3.0",
      at: "",
      result: "reverted",
      reason: "Jellyfin did not start",
    },
  });
  await w.goto(`${url}/open#ticket=${sessions?.issue()}&to=watch`);
  await w.getByRole("heading", { name: "Loge 0.3.0 did not work here" }).waitFor();
  await w
    .getByText("Loge 0.2.2 is back, with your settings and data as they were before (Jellyfin did not start).")
    .waitFor();
  // it waits for the user
  await w.waitForTimeout(300);
  expect(w.url()).toBe(`${url}/open`);
  expect(updates.dismiss).not.toHaveBeenCalled();
  await w.locator("#went-back").getByRole("button", { name: "OK" }).click();
  await w.waitForURL(`${playerUrl}/`);
  expect(updates.dismiss).toHaveBeenCalledOnce();
  await w.goto(`${url}/open#to=watch`);
  await w.waitForURL(`${playerUrl}/`);
  expect(updates.dismiss).toHaveBeenCalledOnce();
  expect(errors).toEqual([]);
});

it("in the Mac's window, whose buttons lie on the bar, leaves them room, and the bar moves it", async () => {
  const ua = await windowAgent();
  const mac = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 800 }, userAgent: ua });
  await mac.addInitScript(asMac);
  const m = await mac.newPage();
  m.setDefaultTimeout(8000);
  m.on("pageerror", (e) => errors.push(e.message));
  const told = () => m.evaluate<string[]>("told.splice(0)");
  await m.goto(`${url}/open#ticket=${sessions?.issue()}&to=watch`);
  await m.waitForURL(`${playerUrl}/`);
  const at: Record<string, number[]> = {};
  for (const where of ["player", "panel"]) {
    await m.locator("#mode").waitFor();
    for (const width of [1280, 900, 720]) {
      await m.setViewportSize({ width, height: 640 });
      await barFits(m, 78);
    }
    await m.setViewportSize({ width: 1280, height: 800 });
    const box = await m.locator("#mode").boundingBox();
    at[where] = [box?.x ?? 0, box?.y ?? 0, box?.width ?? 0, box?.height ?? 0];
    // between the switch and what is in the middle there is nothing but bar
    const x = box?.x ?? 0;
    await m.mouse.move(x - 6, 8);
    await m.mouse.down();
    await m.mouse.move(x + 30, 30, { steps: 4 });
    await m.mouse.up();
    expect(await told()).toEqual(["drag"]);
    await m.mouse.dblclick(x - 6, 8);
    expect(await told()).toEqual(["zoom"]);
    // a click, also one that slips, stays a click
    const watchLink = await m.locator("#mode a").first().boundingBox();
    await m.mouse.move((watchLink?.x ?? 0) + 5, (watchLink?.y ?? 0) + 5);
    await m.mouse.down();
    await m.mouse.move((watchLink?.x ?? 0) + 15, (watchLink?.y ?? 0) + 10);
    expect(await told()).toEqual([]);
    await m.mouse.move((watchLink?.x ?? 0) + 5, 300);
    await m.mouse.up();
    if (where === "player") {
      await m.locator("#mode").getByText("Settings").click();
      await m.waitForURL("**/services");
    }
  }
  // the switch does not jump from one to the other
  for (const [i, v] of (at.player ?? []).entries()) expect(Math.abs((at.panel?.[i] ?? 0) - v)).toBeLessThan(3);
  // German words are longer; the panel has English ones only
  const de = await browser.newContext({ locale: "de-DE", viewport: { width: 720, height: 640 }, userAgent: ua });
  await de.addInitScript(asMac);
  const d = await de.newPage();
  d.setDefaultTimeout(8000);
  await d.goto(`${url}/open#ticket=${sessions?.issue()}&to=watch`);
  await d.getByText("Einstellungen").waitFor();
  for (const width of [720, 768, 900, 1024, 1280]) {
    await d.setViewportSize({ width, height: 640 });
    await barFits(d, 78);
  }
  expect(errors).toEqual([]);
});

it("takes a link to the player only with a click, a slow answer for what it is, and a ticket once", async () => {
  // in a browser signed in here, another site's link to "Watch" is not enough to be sent on to a sign-in
  const linked = await context.newPage();
  await linked.goto(`${url}/open#to=watch`);
  await linked.locator("#go-watch").waitFor();
  await linked.waitForTimeout(300);
  expect(linked.url()).toBe(`${url}/open`);
  await linked.close();

  // a slow computer: what the page asked before the ticket was redeemed answers "nobody signed in" only afterwards
  const slow = await (await browser.newContext({ locale: "en-US" })).newPage();
  slow.setDefaultTimeout(8000);
  let late = false;
  await slow.route("**/api/state", async (route) => {
    if (late) return route.continue();
    late = true;
    const response = await route.fetch();
    await new Promise((r) => setTimeout(r, 1000));
    // the page may have given up on it
    await route.fulfill({ response }).catch(() => {});
  });
  await slow.goto(`${url}/open#ticket=${sessions?.issue()}`);
  await slow.waitForURL("**/services");
  expect(late).toBe(true);
  await slow.unrouteAll({ behavior: "wait" });

  // a used ticket: says what to do instead of an endless spinner
  const again = await context.newPage();
  await again.goto(`${url}/open#ticket=${ticket}`);
  await again.getByText(/used already or is too old/).waitFor();
});
