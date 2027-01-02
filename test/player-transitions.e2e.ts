// From a card to its title's page and back, and from the sign-in to the start page, in Chromium and in WebKit: what
// moves, what must stay where it is, and that nobody waits for it.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, type BrowserContextOptions, chromium, type Page, webkit } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPlayer, DEFAULT_DIST } from "../src/player/server.ts";
import { closeBrowser } from "./close-browser.ts";
import { fakeJellyfin, IDS, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

/** What the film's details and the start page wait for. */
const held: { details: Promise<void> | null; home: Promise<void> | null } = { details: null, home: null };
function hold(what: keyof typeof held): () => void {
  let release = () => {};
  held[what] = new Promise((resolve) => {
    release = () => {
      held[what] = null;
      resolve();
    };
  });
  return release;
}

const jf = fakeJellyfin();
const dataDir = mkdtempSync(join(tmpdir(), "loge-player-transitions-"));
const player = createPlayer({
  dataDir,
  token: TOKEN,
  dist: DEFAULT_DIST,
  fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.host !== "jellyfin.test") throw new TypeError("fetch failed");
    const res = await jf.app.fetch(req);
    if (url.pathname === "/Items/Latest") await held.home;
    if (url.pathname !== `/Items/${IDS.film}` || !res.ok) return res;
    await held.details;
    // More lines than fit beside the picture on a phone.
    return Response.json({ ...((await res.json()) as object), Overview: "An invented film for tests. ".repeat(20) });
  }) as typeof fetch,
  failureDelayMs: 0,
  logSink: () => undefined,
});

let server: ReturnType<typeof serve>;
let base = "";

beforeAll(async () => {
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

/** Writes down each view transition: which parts it has, and whether it was cut short. */
const WATCH = `(() => {
  window.turns = [];
  // This machine may be slower than any phone: the 90 ms after which the page no longer waits only count where asked.
  const wait = window.setTimeout;
  window.setTimeout = (fn, ms, ...rest) => (ms === 90 && !window.hurry ? 0 : wait(fn, ms, ...rest));
  addEventListener("popstate", (e) => {
    if (window.swiped) Object.defineProperty(e, "hasUAVisualTransition", { value: true });
  }, true);
  const start = document.startViewTransition;
  if (!start) return;
  document.startViewTransition = function (change) {
    const turn = { parts: [], over: false };
    window.turns.push(turn);
    const t = start.call(document, change);
    const began = performance.now();
    t.ready.then(() => {
      const names = document.getAnimations().map((a) => a.effect.pseudoElement ?? "");
      turn.parts = [...new Set(names.flatMap((n) => /^::view-transition-group\\((.+)\\)$/.exec(n)?.[1] ?? []))];
    }, () => {});
    t.finished.then(() => { turn.over = true; turn.ms = performance.now() - began; });
    return t;
  };
})()`;
/** As in Safari before 18. */
const WITHOUT = "delete Document.prototype.startViewTransition";

const soon = <T>(what: () => T | Promise<T>) => expect.poll(what, { timeout: 6_000 });

interface Turn {
  parts: string[];
  over: boolean;
  ms: number;
}

const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true };

for (const engine of [chromium, webkit]) {
  // WebKit needs libraries that not every Linux has. CI installs them, so there a missing one is a failure.
  const browser: Browser | null = await engine.launch().catch((e: unknown) => {
    if (engine === chromium || process.env.CI) throw e;
    return null;
  });

  describe.skipIf(!browser)(`the player's transitions in ${engine.name()}`, () => {
    afterEach(async () => {
      held.details = null;
      held.home = null;
      await Promise.all(browser?.contexts().map((c) => c.close()) ?? []);
    });
    afterAll(() => closeBrowser(browser));

    async function signIn(options: BrowserContextOptions = {}, script = WATCH, password: string = USERS.ada.password) {
      if (!browser) throw new Error("no browser");
      const context = await browser.newContext({ locale: "en-US", ...PHONE, ...options });
      context.setDefaultTimeout(15_000);
      const page = await context.newPage();
      await page.addInitScript(script);
      await page.goto(`${base}/login`);
      await page.locator('input[name="username"]').fill(USERS.ada.name);
      await page.locator('input[name="password"]').fill(password);
      // Not by a click: that waits until the page stands still, which a slow machine's does late.
      await page.locator('input[name="password"]').press("Enter");
      return page;
    }
    const curtain = (page: Page) => page.locator(".lg-curtain").count();
    async function start(options: BrowserContextOptions = {}, script = WATCH) {
      const page = await signIn(options, script);
      await page.waitForURL(`${base}/`);
      await soon(() => curtain(page)).toBe(0);
      return page;
    }
    const card = (page: Page) =>
      page.getByRole("region", { name: "New films" }).getByRole("link", { name: /Invented Film/ });
    // By the keyboard, for the same reason as the sign-in; for the page it is a click.
    const openCard = (page: Page) => card(page).press("Enter");
    const turns = (page: Page) => page.evaluate("window.turns") as Promise<Turn[]>;
    const over = async (page: Page, n: number) => {
      await soon(async () => (await turns(page)).filter((t) => t.over).length).toBe(n);
      return turns(page);
    };
    const boxes = async (page: Page) => ({
      picture: await page.locator("[data-title-picture]").boundingBox(),
      name: await page.getByRole("heading", { name: "Invented Film", level: 1 }).boundingBox(),
    });

    it.each([
      ["on a phone", PHONE],
      ["in a window", { viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false }],
      ["on a large screen", { viewport: { width: 1920, height: 1080 }, isMobile: false, hasTouch: false }],
    ])("leaves the picture and the name where they are when the details come, %s (2026-12-26)", async (_, options) => {
      const release = hold("details");
      const page = await start(options);
      await openCard(page);
      await page.getByRole("status").getByText("Loading").waitFor({ state: "attached" });
      await over(page, 1);
      const before = await boxes(page);
      release();
      await page.getByRole("link", { name: /^Resume/ }).waitFor();
      // The text has become taller than the picture, which used to grow with it.
      const head = await page.locator("main section").first().boundingBox();
      if (options === PHONE) expect(head?.height).toBeGreaterThan((before.picture?.height ?? 0) + 50);
      expect(await boxes(page)).toEqual(before);
    });

    it("turns the card's picture into the page's, and back, also while the details come", async () => {
      const release = hold("details");
      const page = await start();
      await openCard(page);
      await soon(async () => (await turns(page))[0]?.parts.length).toBeGreaterThan(0);
      release();
      const [there] = await over(page, 1);
      expect(there?.parts).toContain("title-picture");
      // It ran to its end: an element taken away on the way would have cut it short.
      expect(there?.ms).toBeGreaterThan(300);

      await page.getByRole("button", { name: "Back" }).click();
      await card(page).waitFor();
      const [, back] = await over(page, 2);
      expect(back?.parts).toContain("title-picture");
      // Nothing keeps a name, and with it a layer of its own.
      expect(await page.locator('[data-turning], [style*="view-transition-name"]').count()).toBe(0);
    });

    it("turns round when somebody goes back on the way, and keeps out of a swipe the browser has shown", async () => {
      const page = await start();
      await openCard(page);
      await soon(async () => (await turns(page))[0]?.parts.length).toBeGreaterThan(0);
      await page.evaluate("history.back()");
      await card(page).waitFor();
      const [, back] = await over(page, 2);
      expect(back?.parts).toContain("title-picture");
      expect(await page.locator('[data-turning], [style*="view-transition-name"]').count()).toBe(0);

      await openCard(page);
      await over(page, 3);
      await page.evaluate("window.swiped = true; history.back()");
      await card(page).waitFor();
      expect((await turns(page)).length).toBe(3);
    });

    it("does not wait for a browser that is slow to begin, and fades from the second time on", async () => {
      const page = await start(
        {},
        `${WATCH};(() => {
        window.hurry = true;
        // Begins only when it is told not to wait.
        document.startViewTransition = (change) => {
          window.turns.push({});
          let skip;
          const updateCallbackDone = new Promise((resolve) => { skip = resolve; }).then(change);
          const ready = updateCallbackDone.then(() => Promise.reject(new Error("skipped")));
          return { updateCallbackDone, ready, finished: updateCallbackDone, skipTransition: () => skip() };
        };
      })()`,
      );
      for (let i = 0; i < 3; i++) {
        await openCard(page);
        await page.getByRole("link", { name: /^Resume/ }).waitFor();
        await page.getByRole("button", { name: "Back" }).click();
        await card(page).waitFor();
      }
      expect((await turns(page)).length).toBe(2);
    });

    it("takes a tap while it moves", async () => {
      const page = await start();
      await openCard(page);
      await soon(async () => (await turns(page))[0]?.parts.length).toBeGreaterThan(0);
      const at = await page.getByRole("button", { name: "Back" }).boundingBox();
      if (!at) throw new Error("no button");
      await page.mouse.click(at.x + 10, at.y + 10);
      await page.waitForURL(`${base}/`);
      await card(page).waitFor();
    });

    it("moves nothing on other ways, and nothing at all with reduced motion", async () => {
      const page = await start();
      await page.getByRole("link", { name: "Films" }).last().click();
      await page.getByRole("heading", { name: "Films", level: 1 }).waitFor();
      expect(await turns(page)).toEqual([]);

      const calm = await signIn({ reducedMotion: "reduce" });
      await calm.waitForURL(`${base}/`);
      expect(await curtain(calm)).toBe(0);
      await openCard(calm);
      await calm.getByRole("link", { name: /^Resume/ }).waitFor();
      expect(await turns(calm)).toEqual([]);
    });

    it("fades where the browser has no view transitions", async () => {
      const page = await start({}, WITHOUT);
      await page.evaluate(`(() => {
        const animate = Element.prototype.animate;
        window.faded = [];
        Element.prototype.animate = function (...a) { window.faded.push(this.id); return animate.apply(this, a); };
      })()`);
      await openCard(page);
      await page.getByRole("link", { name: /^Resume/ }).waitFor();
      await page.getByRole("button", { name: "Back" }).click();
      await card(page).waitFor();
      expect(await page.evaluate("window.faded")).toEqual(["main", "main"]);
    });

    it("covers the wait after the sign-in, opens with the start page's answer, and never waits for long", async () => {
      const wrong = await signIn({}, WATCH, "not-the-password");
      await wrong.getByRole("alert").waitFor();
      expect(await curtain(wrong)).toBe(0);

      const release = hold("home");
      const page = await signIn();
      await soon(() => curtain(page)).toBe(1);
      expect(page.url()).toContain("/login");
      release();
      await card(page).waitFor();
      await soon(() => curtain(page)).toBe(0);

      hold("home");
      const slow = await signIn();
      await slow.waitForURL(`${base}/`, { timeout: 5_000 });
      await soon(() => curtain(slow)).toBe(0);
    });
  });
}
