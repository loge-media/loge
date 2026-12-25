// The player's controls under a finger, a mouse, keys and a screen reader, in Chromium and in WebKit: iPhones and iPads
// have only WebKit, and it says other things about a tap. The film is made up (no codecs needed): a <video> that only
// keeps the time and writes down what is asked of it.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, type BrowserContextOptions, chromium, type Page, webkit } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPlayer, DEFAULT_DIST } from "../src/player/server.ts";
import { fakeJellyfin, IDS, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

const jf = fakeJellyfin();
const dataDir = mkdtempSync(join(tmpdir(), "loge-player-controls-"));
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

/** Ten minutes of nothing. `film.jumps`, `film.paused` and `film.full` say what the page asked for, `timers` what waits. */
const FILM = `(() => {
  const film = (window.film = { jumps: [], paused: true, full: 0, time: 0 });
  // the three seconds until the controls fade, as long as they run
  const timers = (window.timers = new Set());
  const { setTimeout: wait, clearTimeout: forget } = window;
  window.setTimeout = (fn, ms, ...rest) => {
    const id = wait(() => { timers.delete(id); fn(...rest); }, ms);
    if (ms === 3000) timers.add(id);
    return id;
  };
  window.clearTimeout = (id) => { timers.delete(id); forget(id); };
  const own = (name, d) => Object.defineProperty(HTMLMediaElement.prototype, name, { configurable: true, ...d });
  const say = (el, ...types) => { for (const t of types) el.dispatchEvent(new Event(t)); };
  own("src", { get() { return ""; }, set() { setTimeout(() => say(this, "loadedmetadata", "durationchange"), 20); } });
  own("load", { value() {} });
  own("duration", { get: () => 600 });
  own("readyState", { get: () => 4 });
  own("paused", { get: () => film.paused });
  own("currentTime", {
    get: () => film.time,
    set(t) { film.time = t; film.jumps.push(t); setTimeout(() => say(this, "seeked", "timeupdate"), 5); },
  });
  own("play", { value() { film.paused = false; say(this, "play", "playing"); return Promise.resolve(); } });
  own("pause", { value() { if (!film.paused) { film.paused = true; say(this, "pause"); } } });
  Element.prototype.requestFullscreen = function () { film.full++; return Promise.resolve(); };
  setInterval(() => {
    if (film.paused) return;
    film.time += 0.25;
    const el = document.querySelector("video");
    if (el) say(el, "timeupdate");
  }, 250);
})()`;

interface Film {
  jumps: number[];
  paused: boolean;
  full: number;
}

const film = (page: Page) => page.evaluate("window.film") as Promise<Film>;

/** 1 with the controls shown, 0 with them faded out. */
const controls = (page: Page) =>
  page.evaluate(`(() => {
    let o = 1;
    for (let e = document.querySelector("input[type=range]"); e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity);
    return o;
  })()`) as Promise<number>;

const shown = (page: Page) => expect.poll(() => controls(page), { timeout: 2_000 }).toBe(1);
const hidden = (page: Page, timeout = 5_000) => expect.poll(() => controls(page), { timeout }).toBe(0);

/** where the knob of the time line is, in seconds */
const position = (page: Page) => page.locator("input[type=range]").first().inputValue();

/** Until they have faded, started by a mouse, which has always worked: so each test is about one thing. */
async function rest(page: Page) {
  await page.mouse.move(PICTURE.x, PICTURE.y + 5);
  await page.mouse.move(PICTURE.x, PICTURE.y);
  await hidden(page);
}

/** The middle of an element, also of one that is faded out. */
async function middle(page: Page, role: "button" | "slider", name: string) {
  const box = await page.getByRole(role, { name, exact: true }).last().boundingBox();
  if (!box) throw new Error(`no ${name}`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true };
const DESK: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
/** on the picture, away from every button */
const PICTURE = { x: 195, y: 250 };

for (const engine of [chromium, webkit]) {
  // WebKit needs libraries that not every Linux has. CI installs them, so there a missing one is a failure.
  const browser: Browser | null = await engine.launch().catch((e: unknown) => {
    if (engine === chromium || process.env.CI) throw e;
    return null;
  });

  describe.skipIf(!browser)(`the player's controls in ${engine.name()}`, () => {
    afterEach(async () => {
      await Promise.all(browser?.contexts().map((c) => c.close()) ?? []);
    });
    afterAll(() => browser?.close());

    async function watch(options: BrowserContextOptions): Promise<Page> {
      if (!browser) throw new Error("no browser");
      const context = await browser.newContext({ locale: "en-US", ...options });
      await context.addInitScript(FILM);
      const page = await context.newPage();
      await page.goto(`${base}/login`);
      await page.locator('input[name="username"]').fill(USERS.ada.name);
      await page.locator('input[name="password"]').fill(USERS.ada.password);
      await page.locator('button[type="submit"]').click();
      // the start page is there for good (WebKit gives up on a page that is still on its way)
      await page.getByRole("heading", { name: "Continue watching" }).waitFor();
      await page.goto(`${base}/watch/${IDS.film}?restart=true`);
      await expect.poll(async () => (await film(page)).paused, { timeout: 10_000 }).toBe(false);
      return page;
    }

    it("fade by themselves once the film runs, without a touch or a move before", async () => {
      const page = await watch(PHONE);
      await shown(page);
      await hidden(page);
      expect((await film(page)).paused).toBe(false);
    });

    it("a tap on the picture shows them, the next one hides them, and neither pauses", async () => {
      const page = await watch(PHONE);
      await rest(page);
      await page.touchscreen.tap(PICTURE.x, PICTURE.y);
      await shown(page);
      await page.waitForTimeout(600); // or it is a double tap
      await page.touchscreen.tap(PICTURE.x, PICTURE.y);
      await hidden(page, 1_500); // by the tap, not by the three seconds
      expect((await film(page)).paused).toBe(false);
    });

    it("a tap where a button has faded out only brings the controls back", async () => {
      const page = await watch(PHONE);
      await rest(page);
      const pause = await middle(page, "button", "Pause");
      const line = await middle(page, "slider", "Position");
      for (const spot of [pause, line]) {
        await page.touchscreen.tap(spot.x, spot.y);
        await shown(page);
        expect(await film(page)).toMatchObject({ paused: false, jumps: [] });
        await page.touchscreen.tap(PICTURE.x, PICTURE.y);
        await hidden(page);
      }
      await page.touchscreen.tap(PICTURE.x, PICTURE.y);
      await shown(page);
      await page.touchscreen.tap(pause.x, pause.y);
      expect((await film(page)).paused).toBe(true);
    });

    it("two quick taps go to full screen and do not pause", async () => {
      const page = await watch(PHONE);
      await rest(page);
      await page.touchscreen.tap(PICTURE.x, PICTURE.y);
      await page.touchscreen.tap(PICTURE.x, PICTURE.y);
      // Playwright's WebKit makes no double click of two taps, so there only the pause can be checked.
      expect(await film(page)).toMatchObject({ paused: false, full: engine === chromium ? 1 : 0 });
    });

    it("the time line jumps when iOS moves the knob only after the finger has left", async () => {
      const page = await watch(PHONE);
      await page.evaluate(`(() => {
        const el = document.querySelector("input[type=range]");
        const press = (t) => el.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerType: "touch" }));
        press("pointerdown");
        press("pointerup");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "300");
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      await expect.poll(async () => (await film(page)).jumps).toEqual([300]);
      // and it runs on from there
      await expect
        .poll(() => page.getByRole("slider", { name: "Position" }).inputValue(), { timeout: 3_000 })
        .toBe("301");
    });

    it("a drag along the time line that the system breaks off, as for a call, leaves the film where it is", async () => {
      const page = await watch(PHONE);
      const line = await middle(page, "slider", "Position");
      if (engine === chromium) {
        const cdp = await page.context().newCDPSession(page);
        const touch = (type: string, x?: number) =>
          cdp.send("Input.dispatchTouchEvent", {
            type: type as "touchStart",
            touchPoints: x === undefined ? [] : [{ x, y: line.y }],
          });
        await touch("touchStart", line.x);
        for (const by of [20, 40, 60]) await touch("touchMove", line.x + by);
        await expect.poll(async () => Number(await position(page))).toBeGreaterThan(300);
        await touch("touchCancel");
      } else {
        // Playwright cannot do this to WebKit. By its source it says `change` after `touchcancel`, Chromium says nothing.
        await page.evaluate(`(() => {
          const el = document.querySelector("input[type=range]");
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "400");
          for (const t of ["input", "touchcancel", "change"]) el.dispatchEvent(new Event(t, { bubbles: true }));
        })()`);
      }
      // the knob is back, the clock runs, and the controls fade
      await expect.poll(async () => Number(await position(page))).toBeLessThan(60);
      await hidden(page);
      expect(await film(page)).toMatchObject({ paused: false, jumps: [] });
      await page.touchscreen.tap(PICTURE.x, PICTURE.y);
      await shown(page);
    });

    it.skipIf(engine !== chromium)(
      "a drag still jumps, once, when the finger strays far from the time line",
      async () => {
        const page = await watch(PHONE);
        const line = await middle(page, "slider", "Position");
        const cdp = await page.context().newCDPSession(page);
        const touch = (type: string, ...touchPoints: { x: number; y: number }[]) =>
          cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints });
        await touch("touchStart", line);
        for (const by of [10, 30, 60, 90]) await touch("touchMove", { x: line.x + by / 2, y: line.y - 3 * by });
        await page.waitForTimeout(200);
        expect((await film(page)).jumps).toEqual([]);
        await touch("touchEnd");
        await expect.poll(async () => (await film(page)).jumps.length).toBe(1);
        expect((await film(page)).jumps[0]).toBeGreaterThan(250);
        await hidden(page);
      },
    );

    it("the time line jumps when it loses the focus with a key still held, and works again after that", async () => {
      const page = await watch(DESK);
      const slider = page.getByRole("slider", { name: "Position" });
      await slider.focus();
      await page.keyboard.down("ArrowRight");
      await slider.blur(); // the `keyup` goes elsewhere
      await expect.poll(async () => (await film(page)).jumps.length).toBe(1);
      await page.keyboard.up("ArrowRight");
      await hidden(page);

      // Tab leaves it with a key held, too; a screen reader then moves it without any press.
      await slider.focus();
      await page.keyboard.press("Tab");
      await page.evaluate(`(() => {
        const el = document.querySelector("input[type=range]");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "300");
        for (const t of ["input", "change"]) el.dispatchEvent(new Event(t, { bubbles: true }));
      })()`);
      await expect.poll(async () => (await film(page)).jumps.slice(1)).toEqual([300]);
      await hidden(page);
    });

    it("after a swipe over the picture the next key press on it counts", async () => {
      const page = await watch(PHONE);
      if (engine === chromium) {
        const cdp = await page.context().newCDPSession(page);
        const touch = (type: string, y?: number) =>
          cdp.send("Input.dispatchTouchEvent", {
            type: type as "touchStart",
            touchPoints: y === undefined ? [] : [{ x: PICTURE.x, y }],
          });
        await touch("touchStart", PICTURE.y);
        for (const by of [20, 60, 120]) await touch("touchMove", PICTURE.y + by);
        await touch("touchEnd");
      } else {
        await page.evaluate(`(() => {
          const el = document.querySelector("[aria-label=Pause]");
          for (const t of ["pointerdown", "pointercancel"]) el.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerType: "touch" }));
        })()`);
      }
      expect((await film(page)).paused).toBe(false);
      await page.getByRole("button", { name: "Pause", exact: true }).first().focus();
      await page.keyboard.press("Enter");
      expect((await film(page)).paused).toBe(true);
    });

    it("come back when a key moves the focus, so that it is never on something unseen", async () => {
      const page = await watch(DESK);
      await hidden(page);
      await page.keyboard.press("Tab");
      await shown(page);
      expect((await film(page)).paused).toBe(false);
    });

    it("leave nothing behind when the player is left", async () => {
      const page = await watch(DESK);
      const timers = () => page.evaluate("window.timers.size");
      await page.mouse.move(600, 300);
      await expect.poll(timers).toBe(1);
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await page.getByRole("slider", { name: "Position" }).waitFor({ state: "detached" });
      expect(await timers()).toBe(0);
    });

    it("a screen reader's click, which nothing pressed, still pauses, also after a tap", async () => {
      const page = await watch(PHONE);
      await rest(page);
      await page.touchscreen.tap(PICTURE.x, PICTURE.y);
      await shown(page);
      await page.evaluate("document.querySelector('[aria-label=Pause]').click()");
      expect((await film(page)).paused).toBe(true);
    });

    it("a mouse works as before: move shows, click pauses, double click fills the screen, the time line jumps once", async () => {
      const page = await watch(DESK);
      await rest(page);
      await page.mouse.move(600, 300);
      await shown(page);
      await page.mouse.click(600, 200);
      expect((await film(page)).paused).toBe(true);
      await page.mouse.click(600, 200);
      expect((await film(page)).paused).toBe(false);
      await page.mouse.dblclick(600, 200);
      expect(await film(page)).toMatchObject({ paused: false, full: 1 });

      const line = await middle(page, "slider", "Position");
      await page.mouse.move(line.x, line.y);
      await page.mouse.down();
      await page.mouse.move(line.x + 200, line.y, { steps: 4 });
      expect((await film(page)).jumps).toEqual([]);
      await page.mouse.up();
      await page.waitForTimeout(100);
      const { jumps } = await film(page);
      expect(jumps).toHaveLength(1);
      expect(jumps[0]).toBeGreaterThan(320);
    });

    it("stay while the time line is held, however long", async () => {
      const page = await watch(DESK);
      const line = await middle(page, "slider", "Position");
      await page.mouse.move(line.x, line.y);
      await page.mouse.down();
      await page.waitForTimeout(3_600);
      expect(await controls(page)).toBe(1);
      await page.mouse.up();
      await expect.poll(async () => (await film(page)).jumps.length).toBe(1);
      await hidden(page);
    });

    it("stay away while the mouse rests, also where a button was", async () => {
      const page = await watch(DESK);
      for (const spot of [await middle(page, "button", "Pause"), { x: 600, y: 300 }]) {
        await page.mouse.move(spot.x, spot.y);
        await shown(page);
        await hidden(page);
        const until = Date.now() + 3_800;
        while (Date.now() < until) {
          expect(await controls(page)).toBe(0);
          await page.waitForTimeout(100);
        }
      }
      expect((await film(page)).paused).toBe(false);
    });

    it("keys work as before: Space pauses, a held arrow on the time line jumps once, on release", async () => {
      const page = await watch(DESK);
      await page.keyboard.press("Space");
      expect((await film(page)).paused).toBe(true);
      await page.keyboard.press("Space");
      expect((await film(page)).paused).toBe(false);
      await page.keyboard.press("ArrowRight");
      expect((await film(page)).jumps).toHaveLength(1);

      await page.getByRole("slider", { name: "Position" }).focus();
      for (let i = 0; i < 3; i++) await page.keyboard.down("ArrowRight");
      expect((await film(page)).jumps).toHaveLength(1);
      await page.keyboard.up("ArrowRight");
      await expect.poll(async () => (await film(page)).jumps.length).toBe(2);
    });
  });
}
