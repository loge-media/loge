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
import { closeBrowser } from "./close-browser.ts";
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
    if (film.paused || film.stuck) return;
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
    afterAll(() => closeBrowser(browser));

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

    /** The caps the player asked Jellyfin for, newest last. */
    const caps = () => jf.state.playbackBodies.map((b) => (b as { MaxStreamingBitrate?: number }).MaxStreamingBitrate);
    const kept = (page: Page) => page.evaluate("localStorage.getItem('loge-player-quality')");
    const quality = (page: Page) => page.getByRole("button", { name: "Quality" });
    const focusedStep = (page: Page) => page.locator("[role=menuitemradio]:focus").textContent({ timeout: 2_000 });
    const step = (page: Page, name: string) => page.getByRole("menuitemradio", { name, exact: true });

    it("the quality is picked with a mouse, applies from where the film is, and is kept on this device", async () => {
      const page = await watch(DESK);
      // another sound and a subtitle than the film starts with
      await page.getByRole("button", { name: "Audio and subtitles" }).click();
      await page
        .getByRole("menuitem", { name: /^English/ })
        .first()
        .click();
      await expect.poll(() => (jf.state.playbackBodies.at(-1) as Record<string, unknown>).AudioStreamIndex).toBe(2);
      await expect.poll(async () => (await film(page)).paused, { timeout: 10_000 }).toBe(false);
      await page.getByRole("button", { name: "Audio and subtitles" }).click();
      await page.getByRole("menuitem", { name: /^English · SUBRIP/i }).click();
      await page.evaluate("window.film.time = 120");
      await quality(page).click();
      await expect.poll(() => step(page, "720p · 2 Mbit/s").getAttribute("aria-checked")).toBe("false");
      expect(await page.getByRole("menuitemradio", { name: /^Auto/ }).getAttribute("aria-checked")).toBe("true");
      const asked = jf.state.playbackBodies.length;
      await step(page, "720p · 2 Mbit/s").click();
      await expect.poll(() => caps().slice(asked)).toEqual([2_000_000]);
      const body = jf.state.playbackBodies.at(-1) as Record<string, unknown>;
      expect(Number(body.StartTimeTicks)).toBeGreaterThan(1_190_000_000);
      expect([body.AudioStreamIndex, body.SubtitleStreamIndex]).toEqual([2, 3]);
      expect(await kept(page)).toBe("2000000");
      // the next film starts with it, without timing the line
      const timed: string[] = [];
      page.on("request", (r) => {
        if (r.url().includes("/api/speed")) timed.push(r.url());
      });
      const before = jf.state.playbackBodies.length;
      await page.reload();
      await expect.poll(() => caps().slice(before)).toEqual([2_000_000]);
      expect(timed).toEqual([]);
      // The file as it is: it plays that way already, so nothing starts again.
      await quality(page).click();
      await page.getByRole("menuitemradio", { name: /^Original/ }).click();
      await expect.poll(() => kept(page)).toBe("original");
      await page.waitForTimeout(300);
      expect(caps().slice(before)).toEqual([2_000_000]);
    });

    it("the quality is picked with a finger, and every button fits on a phone", async () => {
      for (const width of [390, 360]) {
        const page = await watch({ ...PHONE, viewport: { width, height: 760 } });
        const right = await page.evaluate(`Math.max(...[...document.querySelectorAll("[data-remote-row] button")]
          .filter((b) => b.offsetParent).map((b) => b.getBoundingClientRect().right))`);
        expect(right).toBeLessThanOrEqual(width);
        const button = await quality(page).boundingBox();
        expect(Math.min(button?.width ?? 0, button?.height ?? 0)).toBeGreaterThan(41);
        await rest(page);
        await page.touchscreen.tap(PICTURE.x, PICTURE.y);
        await shown(page);
        await quality(page).tap();
        await step(page, "480p · 1 Mbit/s").tap();
        await expect.poll(() => caps().at(-1)).toBe(1_000_000);
        await page.context().close();
      }
    });

    it("the quality is picked with the keyboard", async () => {
      const page = await watch(DESK);
      await quality(page).focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => page.getByRole("menuitemradio").count()).toBe(7);
      // The entries are there a moment before the focus is on one, and a key pressed in between is lost.
      await expect.poll(() => page.locator("[role=menuitemradio]:focus").count()).toBe(1);
      await page.keyboard.press("End");
      await expect.poll(() => focusedStep(page)).toBe("480p · 1 Mbit/s");
      await page.keyboard.press("ArrowUp");
      await expect.poll(() => focusedStep(page)).toBe("720p · 2 Mbit/s");
      await page.keyboard.press("Enter");
      await expect.poll(() => caps().at(-1)).toBe(2_000_000);
    });

    it("a television's remote reaches the buttons and picks a quality with arrows, OK and Back", async () => {
      const userAgent =
        "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0 Safari/537.36";
      const page = await watch({ viewport: { width: 1920, height: 1080 }, userAgent });
      const focused = () => page.evaluate("document.activeElement.getAttribute('aria-label')");
      const back = `window.dispatchEvent(Object.defineProperty(new KeyboardEvent("keydown", { key: "GoBack", bubbles: true, cancelable: true }), "keyCode", { value: 461 }))`;
      // without a button in focus, the arrows jump in the film and OK pauses it
      await page.keyboard.press("ArrowRight");
      await expect.poll(async () => (await film(page)).jumps.length).toBe(1);
      await page.keyboard.press("Enter");
      await expect.poll(async () => (await film(page)).paused).toBe(true);
      await page.keyboard.press("Enter");
      await expect.poll(async () => (await film(page)).paused).toBe(false);
      await page.keyboard.press("ArrowDown");
      for (let i = 0; i < 12 && (await focused()) !== "Quality"; i++) await page.keyboard.press("ArrowRight");
      expect(await focused()).toBe("Quality");
      expect((await film(page)).jumps).toHaveLength(1);
      // Back closes the menu and stays in the film
      await page.keyboard.press("Enter");
      await step(page, "720p · 4 Mbit/s").waitFor();
      await expect.poll(() => page.evaluate("!!document.activeElement.closest('[role=menu]')")).toBe(true);
      await page.evaluate(back);
      await expect.poll(() => page.getByRole("menuitemradio").count()).toBe(0);
      expect(page.url()).toContain("/watch/");
      await expect.poll(focused).toBe("Quality");
      await page.keyboard.press("Enter");
      await step(page, "720p · 4 Mbit/s").waitFor();
      for (let i = 0; i < 8; i++) {
        if ((await focusedStep(page)) === "720p · 4 Mbit/s") break;
        await page.keyboard.press("ArrowDown");
      }
      await page.keyboard.press("Enter");
      await expect.poll(() => caps().at(-1)).toBe(4_000_000);
      await expect.poll(() => page.getByRole("menuitemradio").count()).toBe(0);
      await page.evaluate(back);
      await expect.poll(() => page.url()).not.toContain("/watch/");
    });

    /**
     * The film on a line of `mbit` (0 = no answer), in these versions. `health` is what the server says of its encoder.
     * Returns what was asked for: version and cap.
     */
    async function slowly(
      page: Page,
      versions: Record<string, unknown>[],
      { mbit: line, health = null }: { mbit: number | (() => number); health?: Record<string, unknown> | null },
    ) {
      const plays: { id: string; cap: number }[] = [];
      await page.route("**/api/speed?*", async (route) => {
        const bytes = Number(new URL(route.request().url()).searchParams.get("bytes"));
        // what is asked for in the same moment shares the line, too
        if (typeof line !== "number") await new Promise((ok) => setTimeout(ok, 100));
        const mbit = typeof line === "number" ? line : line();
        if (!mbit) return route.abort();
        await new Promise((ok) => setTimeout(ok, (bytes * 8) / (mbit * 1000)));
        await route
          .fulfill({ body: Buffer.alloc(bytes), contentType: "application/octet-stream" })
          .catch(() => undefined);
      });
      await page.route(`**/api/items/${IDS.film}`, async (route) => {
        const item = await (await route.fetch()).json();
        const [first] = item.versions;
        await route.fulfill({
          json: { ...item, lastVersion: null, versions: versions.map((v) => ({ ...first, origin: "stream", ...v })) },
        });
      });
      await page.route(`**/api/items/${IDS.film}/play`, async (route) => {
        const { mediaSourceId, maxBitrate } = route.request().postDataJSON();
        plays.push({ id: mediaSourceId, cap: maxBitrate });
        // the page may close (the test is over) while this answer is on its way
        const play = await route
          .fetch({ postData: { ...route.request().postDataJSON(), mediaSourceId: IDS.source } })
          .then((r) => r.json())
          .catch(() => undefined);
        if (!play) return;
        const bitrate = Number(versions.find((v) => v.id === mediaSourceId)?.bitrate);
        const converts = bitrate > maxBitrate;
        await route.fulfill({
          json: {
            ...play,
            // the player goes on with the version the answer names
            mediaSourceId,
            ...{ remote: true, bitrate: Math.min(bitrate, maxBitrate), videoTranscode: converts },
            method: converts ? "Transcode" : "DirectPlay",
          },
        });
      });
      await page.route("**/play-health?*", (route) => route.fulfill({ json: { transcode: health } }));
      return plays;
    }
    const FHD = { id: "a".repeat(32), name: "FHD", height: 1080, bitrate: 9_000_000, sizeGb: 6 };
    const HD = { id: "b".repeat(32), name: "HD", height: 720, bitrate: 1_800_000, sizeGb: 1.3 };
    const rewatch = async (page: Page, plays: unknown[]) => {
      await page.reload();
      await expect.poll(() => plays.length, { timeout: 8_000 }).toBe(1);
      await expect.poll(async () => (await film(page)).paused).toBe(false);
    };
    const stall = (page: Page) =>
      page.evaluate(`document.querySelector("video").dispatchEvent(new Event("waiting")); window.film.stuck = true`);

    it("starts the version that is ready and gets through a slow line, and the best one on a fast line", async () => {
      const page = await watch(DESK);
      const slow = await slowly(page, [FHD, HD], { mbit: 3 });
      await rewatch(page, slow);
      expect(slow[0]?.id).toBe(HD.id);
      expect(slow[0]?.cap).toBeLessThan(2_300_000);
      await page.unrouteAll();
      const fast = await slowly(page, [FHD, HD], { mbit: 400 });
      await rewatch(page, fast);
      expect(fast.map((p) => p.id)).toEqual([FHD.id]);
      // as it is, not converted; how much more room was measured depends on how busy this machine is
      expect(fast[0]?.cap).toBeGreaterThanOrEqual(FHD.bitrate);
    });

    /** The film's page, whose pictures take `ms` and leave a sixth of a line of 5 Mbit/s to anything else meanwhile. */
    async function pictures(page: Page, ms: number) {
      const loading = new Set<unknown>();
      const isPicture = (r: { url(): string }) => r.url().includes("/Images/");
      page.on("request", (r) => isPicture(r) && loading.add(r));
      page.on("requestfinished", (r) => loading.delete(r));
      page.on("requestfailed", (r) => loading.delete(r));
      await page.route("**/Images/**", async (route) => {
        await new Promise((ok) => setTimeout(ok, ms));
        await route.fulfill({ body: "JPEGDATA", contentType: "image/jpeg" }).catch(() => undefined);
      });
      const plays = await slowly(page, [FHD, HD], { mbit: () => (loading.size ? 0.8 : 5) });
      await page.goto(`${base}/item/${IDS.film}`);
      const play = page.getByRole("link", { name: /^(Play|Resume)/ }).first();
      await play.waitFor();
      return { plays, loading, play };
    }

    it("the line is timed when the pictures of the film's page are through, not in their company", async () => {
      const page = await watch(DESK);
      const timed = page.waitForResponse((r) => r.url().includes("/api/speed?bytes=65536"));
      const { plays, loading, play } = await pictures(page, 1_500);
      expect(loading.size).toBeGreaterThan(0);
      await timed;
      expect(loading.size).toBe(0);
      await page.waitForTimeout(1_000);
      await play.click();
      await expect.poll(() => plays.length, { timeout: 8_000 }).toBe(1);
      expect(plays[0]?.cap).toBeGreaterThan(2_500_000);
      expect(plays[0]?.cap).toBeLessThan(4_000_000);
    });

    it("'Play' before that does not wait for the pictures, and what it times then is not kept", async () => {
      const page = await watch(DESK);
      const { plays, loading, play } = await pictures(page, 6_000);
      expect(loading.size).toBeGreaterThan(0);
      let timed = 0;
      page.on("request", (r) => {
        if (r.url().includes("/api/speed?bytes=65536")) timed += 1;
      });
      await play.click();
      await expect.poll(() => plays.length, { timeout: 8_000 }).toBe(1);
      // only Chromium stops loading the pictures of a page that was left
      if (engine === chromium) expect(plays[0]?.cap).toBeGreaterThan(2_500_000);
      expect(timed).toBe(1);
      await page.goBack();
      await expect.poll(() => timed, { timeout: 15_000 }).toBe(2);
    });

    it("says that the line is slow, not the source, and offers a lower quality for a stream from the internet", async () => {
      const page = await watch(DESK);
      await page.evaluate("localStorage.setItem('loge-player-quality', 'original')");
      // The player counts on 70 % of the line: with 3 that is 2.1, and a machine that answers 30 ms late falls below the 2.
      const plays = await slowly(page, [FHD], { mbit: 4 });
      await rewatch(page, plays);
      await stall(page);
      await page.getByText("Your connection is too slow").waitFor({ timeout: 12_000 });
      await page.getByRole("button", { name: "Lower quality" }).click();
      await expect.poll(() => plays.at(-1)).toEqual({ id: FHD.id, cap: 2_000_000 });
    });

    it("says that the source is slow when the line has room, and offers no lower quality", async () => {
      const page = await watch(DESK);
      await page.evaluate("localStorage.setItem('loge-player-quality', 'original')");
      const plays = await slowly(page, [FHD, HD], { mbit: 60 });
      await rewatch(page, plays);
      await stall(page);
      await page.getByText("The source is too slow").waitFor({ timeout: 12_000 });
      expect(await page.getByRole("button", { name: "Lower quality" }).count()).toBe(0);
      expect(await page.getByRole("button", { name: /^(Smaller version|Other version)/ }).count()).toBe(1);
    });

    it("a server that cannot keep up: one try with less, then it says so, and a ready version ends it", async () => {
      const page = await watch(DESK);
      await page.evaluate("localStorage.setItem('loge-player-quality', '8000000')");
      const health = { speed: 0.4, videoDirect: false, hardware: false };
      const alone = await slowly(page, [FHD], { mbit: 60, health });
      await rewatch(page, alone);
      await stall(page);
      await page.getByText(/server can.t keep up/).waitFor({ timeout: 12_000 });
      await page.getByRole("button", { name: "Lower quality" }).click();
      await expect.poll(() => alone.length).toBe(2);
      expect(alone[1]).toEqual({ id: FHD.id, cap: 4_000_000 });
      await expect.poll(async () => (await film(page)).paused).toBe(false);
      await stall(page);
      await page.getByText(/server can.t keep up/).waitFor({ timeout: 12_000 });
      // it has been tried: no way down, and nothing happens by itself
      expect(await page.getByRole("button", { name: "Lower quality" }).count()).toBe(0);
      await page.waitForTimeout(4_000);
      expect(alone).toHaveLength(2);
    });

    it("says why the film stalls right after a jump, too, when the browser reports the new position late", async () => {
      const page = await watch(DESK);
      await page.evaluate("localStorage.setItem('loge-player-quality', 'original')");
      const plays = await slowly(page, [FHD], { mbit: 3 });
      await rewatch(page, plays);
      // the new position is there, the film waits at it, and only then comes the event for the position
      await page.evaluate(`(() => {
        const video = document.querySelector("video");
        window.film.stuck = true;
        window.film.time += 60;
        video.dispatchEvent(new Event("waiting"));
        video.dispatchEvent(new Event("timeupdate"));
      })()`);
      await page.getByText("Your connection is too slow").waitFor({ timeout: 12_000 });
      // and it goes when the film goes on
      await page.evaluate("window.film.stuck = false");
      await page.getByText("Your connection is too slow").waitFor({ state: "detached" });
    });

    it("a server that cannot keep up: offers the smaller version that is ready", async () => {
      const page = await watch(DESK);
      await page.evaluate("localStorage.setItem('loge-player-quality', '8000000')");
      const health = { speed: 0.4, videoDirect: false, hardware: false };
      const plays = await slowly(page, [FHD, HD], { mbit: 60, health });
      await page.goto(`${base}/watch/${IDS.film}?v=${FHD.id}`);
      await expect.poll(() => plays.length, { timeout: 8_000 }).toBe(1);
      expect(plays[0]?.id).toBe(FHD.id);
      await expect.poll(async () => (await film(page)).paused).toBe(false);
      await stall(page);
      await page.getByRole("button", { name: "Smaller version: 720p · 1.8 Mbit/s" }).click({ timeout: 12_000 });
      await expect.poll(() => plays.at(-1)?.id).toBe(HD.id);
    });

    it("says that the server prepares the film as long as its encoder gets on, and that it is slow when it stands", async () => {
      const page = await watch(DESK);
      await page.evaluate("localStorage.setItem('loge-player-quality', '8000000')");
      const health = { speed: 0.4, videoDirect: false, hardware: false, reached: 0 };
      const plays = await slowly(page, [FHD], { mbit: 60, health });
      let moving = true;
      await page.route("**/play-health?*", (route) => {
        if (moving) health.reached += 0.1;
        return route.fulfill({ json: { transcode: health } });
      });
      await page.goto(`${base}/watch/${IDS.film}?v=${FHD.id}`);
      await expect.poll(() => plays.length, { timeout: 8_000 }).toBe(1);
      await expect.poll(async () => (await film(page)).paused).toBe(false);
      // nothing of the film is there yet
      await page.evaluate(`Object.defineProperty(document.querySelector("video"), "buffered", {
        configurable: true, value: { length: 0, start: () => 0, end: () => 0 },
      })`);
      await stall(page);
      await page.getByText("The server is preparing the film …").waitFor({ timeout: 12_000 });
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/preparing.png` });
      moving = false;
      await page.getByText("The server can't keep up").waitFor({ timeout: 40_000 });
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
