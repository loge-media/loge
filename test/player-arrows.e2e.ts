// The player with nothing but the arrows and Enter, as a television's remote has them (docs/player.md §2.7m): from the
// profiles to a film, in every state of a page, and nothing different for a mouse, a finger, Tab, fields and menus. The
// built SPA on the real player server, with a fake Jellyfin behind it; names and titles are invented.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, type BrowserContextOptions, chromium, type Page, webkit } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPlayer, DEFAULT_DIST } from "../src/player/server.ts";
import { closeBrowser } from "./close-browser.ts";
import { fakeJellyfin, hex, IDS, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

const TV = "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36";

const film = (n: number) => ({
  Id: hex(0x6000 + n),
  Name: `Tide ${n}`,
  Type: "Movie",
  LocationType: "FileSystem",
  ProductionYear: 1990 + n,
  ImageTags: { Primary: "tagprimary1" },
});
const films = Array.from({ length: 70 }, (_, i) => film(i + 1));

const jf = fakeJellyfin();
/** What the lists do: wait, fail, or have nothing in them. */
let hold: Promise<void> | null = null;
let down = false;
let empty = false;
/** How many films the library has, and how often its second page was asked for. That one fails for as long as `down`. */
let many = 30;
let further = 0;
const LISTS = /^\/(Items(\/Latest)?|UserItems\/Resume|Shows\/NextUp)$/;

const dir = mkdtempSync(join(tmpdir(), "loge-arrows-e2e-"));
const player = createPlayer({
  dataDir: dir,
  token: TOKEN,
  dist: DEFAULT_DIST,
  failureDelayMs: 0,
  freeBytes: async () => 1e12,
  logSink: () => undefined,
  fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.host !== "jellyfin.test") return new Response("PNGDATA", { headers: { "Content-Type": "image/png" } });
    if (LISTS.test(url.pathname)) {
      await hold;
      // what somebody watched, for the suggestions, is asked for on the side
      const from = Number(url.searchParams.get("StartIndex"));
      const library = url.searchParams.get("EnableTotalRecordCount") === "true" && url.search.includes("Movie");
      if (library && from > 0) further++;
      if (down && !url.searchParams.has("Filters")) return new Response("down", { status: 400 });
      const latest = url.pathname === "/Items/Latest";
      if (empty) return Response.json(latest ? [] : { Items: [], TotalRecordCount: 0, StartIndex: 0 });
      if (latest) return Response.json(films.slice(0, 12));
      if (library) {
        const Items = films.slice(0, many).slice(from, from + Number(url.searchParams.get("Limit")));
        return Response.json({ Items, TotalRecordCount: many, StartIndex: from });
      }
    }
    const one = films.find((f) => url.pathname === `/Items/${f.Id}`);
    if (one) return Response.json({ ...one, MediaSources: [] });
    return jf.app.fetch(req);
  }) as typeof fetch,
});

let server: ReturnType<typeof serve>;
let base = "";

beforeAll(async () => {
  const one = { requests: false, keep: false };
  player.settings.save(
    testSettings({
      features: ["films", "series"],
      seerr: null,
      profiles: [
        { userId: USERS.ada.id, name: "ada", lock: "pin", ...one },
        { userId: USERS.ben.id, name: "ben", lock: "pin", ...one },
      ],
    }),
  );
  server = serve({ fetch: player.app.fetch, port: 0, hostname: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** What has the focus, by its name or its first line; "" for the page itself. */
const focused = (page: Page) =>
  page.evaluate<string>(`(() => {
    const el = document.activeElement;
    if (!el || el === document.body || el.id === "main") return "";
    return el.getAttribute("aria-label") || el.innerText?.trim().split("\\n")[0] || el.id && "field" || el.tagName;
  })()`);
/** It is on the screen, below the bar, and has the ring. */
const seen = (page: Page) =>
  page.evaluate<boolean>(`(() => {
    const el = document.activeElement;
    const r = el.getBoundingClientRect();
    const under = !el.closest(".lg-topbar") && r.top < (document.querySelector(".lg-topbar")?.offsetHeight ?? 0);
    return el.matches(":focus-visible") && !under && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth;
  })()`);
const path = (page: Page) => new URL(page.url()).pathname;

const spatial = "chromium with arrows of its own";
for (const [name, launch] of [
  ["chromium", () => chromium.launch()],
  // as some televisions' browsers: it moves the focus itself, unless the page has used the key
  [spatial, () => chromium.launch({ args: ["--enable-spatial-navigation"] })],
  ["webkit", () => webkit.launch()],
] as const) {
  const browser: Browser | null = await launch().catch(() => null);
  describe.skipIf(!browser)(`the arrows in ${name}`, () => {
    afterEach(async () => {
      await Promise.all(browser?.contexts().map((c) => c.close()) ?? []);
      hold = null;
      down = false;
      empty = false;
      many = 30;
      further = 0;
      jf.state.marked.clear();
    });
    afterAll(() => closeBrowser(browser));

    async function open(options: BrowserContextOptions = {}): Promise<Page> {
      const context = await (browser as Browser).newContext({
        locale: "en-US",
        viewport: { width: 1920, height: 1080 },
        reducedMotion: "reduce",
        ...options,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      await page.goto(`${base}/`);
      await page.getByRole("button", { name: "ada, with PIN" }).waitFor();
      return page;
    }
    const press = async (page: Page, ...keys: string[]) => {
      for (const key of keys) await page.keyboard.press(`Arrow${key}`);
      return focused(page);
    };
    const enter = (page: Page) => page.keyboard.press("Enter");
    async function signedIn(options: BrowserContextOptions = { userAgent: TV }): Promise<Page> {
      const page = await open(options);
      await page.getByRole("button", { name: "ada, with PIN" }).press("Enter");
      await page.getByLabel("PIN or password").fill(USERS.ada.password);
      await enter(page);
      await page.getByRole("link", { name: "Resume" }).waitFor();
      return page;
    }

    it("lead from the profiles to a film that starts, with something in focus on every page", async () => {
      const page = await open({ userAgent: TV });
      await expect.poll(() => focused(page)).toBe("ada, with PIN");
      expect(await seen(page)).toBe(true);
      expect(await press(page, "Right")).toBe("ben, with PIN");
      expect(await press(page, "Right")).toBe("ben, with PIN");
      expect(await press(page, "Left")).toBe("ada, with PIN");
      await enter(page);
      await expect.poll(() => focused(page)).toBe("field");
      // out of the field and back; a remote has no Tab
      expect(await press(page, "Down")).toBe("Other profile");
      expect(await press(page, "Up")).toBe("field");
      await page.keyboard.type(USERS.ada.password);
      expect(await press(page, "Down")).toBe("Open");
      await enter(page);

      await expect.poll(() => focused(page)).toBe("Resume");
      expect(await seen(page)).toBe(true);
      expect(await press(page, "Up")).toBe("Start");
      for (const [key, to] of [
        ["Films", "Tide 1"],
        ["Series", "Invented Series"],
      ] as const) {
        expect(await press(page, "Right")).toBe(key);
        await enter(page);
        await expect.poll(() => focused(page)).toBe(to);
        expect(await seen(page)).toBe(true);
        expect(await press(page, "Up", "Up")).toBe(key);
      }
      await press(page, "Left");
      await enter(page);
      await expect.poll(() => focused(page)).toBe("Tide 1");
      expect(await press(page, "Right", "Right", "Down")).toMatch(/^Tide 1\d$/);
      expect(await press(page, "Up")).toBe("Tide 3");

      await page.goto(`${base}/item/${IDS.film}`);
      await expect.poll(() => focused(page)).toBe("Resume");
      expect(await seen(page)).toBe(true);
      await enter(page);
      await expect.poll(() => path(page)).toBe(`/watch/${IDS.film}`);
      await expect
        .poll(() => jf.calls.some((c) => c.method === "POST" && c.path === `/Items/${IDS.film}/PlaybackInfo`))
        .toBe(true);
    });

    it("go from card to card on the start page, past the small buttons, and to 'All' at a row's end", async () => {
      const page = await signedIn();
      await expect.poll(() => focused(page)).toBe("Resume");
      expect(await press(page, "Down")).toBe("Invented Film");
      expect(await press(page, "Down")).toBe("Invented Series");
      expect(await press(page, "Down")).toBe("Tide 1");
      expect(await seen(page)).toBe(true);
      expect(await press(page, ...Array.from({ length: 11 }, () => "Right"))).toBe("Tide 12");
      expect(await seen(page)).toBe(true);
      expect(await press(page, "Right")).toBe("All");
      expect(await press(page, "Right")).toBe("All");
      expect(await press(page, "Left")).toBe("Tide 12");
      expect(await press(page, "Up")).toBe("Invented Series");
      expect(await press(page, "Up")).toBe("Invented Film");
      expect(await press(page, "Up")).toMatch(/^(Resume|Details)$/);
      // the top of the page again, and never the account, whose menu is no way on
      await expect.poll(() => page.evaluate("scrollY")).toBe(0);
      expect(await press(page, "Up")).toBe("Start");
      expect(await press(page, "Up")).toBe("Start");
      expect(await press(page, "Down")).toMatch(/^(Resume|Details)$/);
    });

    it("have a way on while a page loads, when the library is away and when it is empty", async () => {
      const page = await signedIn();
      let open_ = () => {};
      hold = new Promise((r) => {
        open_ = r;
      });
      await page.goto(`${base}/`);
      await page.locator("header nav").waitFor();
      expect(await press(page, "Down")).toBe("Start");
      expect(await press(page, "Right")).toBe("Films");
      open_();
      hold = null;
      await page.getByRole("link", { name: "Resume" }).waitFor();
      // nobody is taken away from where they are
      expect(await focused(page)).toBe("Films");
      expect(await press(page, "Down")).toBe("Resume");

      for (const [at, back] of [
        ["/", "Resume"],
        ["/films", "Tide 1"],
      ] as const) {
        down = true;
        await page.goto(base + at);
        await expect.poll(() => focused(page), { timeout: 20_000 }).toBe("Try again");
        expect(await seen(page)).toBe(true);
        down = false;
        await enter(page);
        await expect.poll(() => focused(page)).toBe(back);
      }

      empty = true;
      for (const [at, link] of [
        ["/", "Start"],
        ["/films", "Films"],
      ] as const) {
        await page.goto(base + at);
        await expect.poll(() => focused(page)).toBe(link);
      }
      await page.goto(`${base}/history`);
      await expect.poll(() => focused(page)).toBe("Start");
    });

    it("come back to the card, and keep the place when a button is off for a moment", async () => {
      const page = await signedIn();
      await expect.poll(() => focused(page)).toBe("Resume");
      await press(page, "Down", "Down");
      expect(await press(page, "Down", "Right", "Right")).toBe("Tide 3");
      const before = await page.evaluate<number>("scrollY");
      expect(before).toBeGreaterThan(0);
      // the router keeps the place with the next frame's scroll event, which this test would be ahead of
      await page.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(0))))");
      await enter(page);
      await page.getByRole("heading", { level: 1, name: "Tide 3" }).waitFor();
      // nothing to play: the first of what one can do
      await expect.poll(() => focused(page)).toBe("Favourite");
      expect(await press(page, "Up")).toBe("Back");
      await enter(page);
      await expect.poll(() => focused(page)).toBe("Tide 3");
      await expect.poll(() => page.evaluate("scrollY")).toBe(before);
      expect(await press(page, "Right")).toBe("Tide 4");

      await page.goto(`${base}/item/${IDS.film}`);
      await expect.poll(() => focused(page)).toBe("Resume");
      const mark = page.getByRole("button", { name: "Mark as watched" });
      for (let i = 0; i < 8 && (await focused(page)) !== "Mark as watched"; i++) await press(page, "Right");
      if ((await focused(page)) !== "Mark as watched") await press(page, "Down");
      for (let i = 0; i < 4 && (await focused(page)) !== "Mark as watched"; i++) await press(page, "Right");
      expect(await focused(page)).toBe("Mark as watched");
      await enter(page);
      await mark.waitFor({ state: "detached" });
      await expect.poll(() => focused(page)).toBe("Watched");
    });

    it("come back to the very link that led away, also where another one leads to the same page", async () => {
      const page = await signedIn();
      await expect.poll(() => focused(page)).toBe("Resume");
      expect(await press(page, "Up", "Right")).toBe("Films");
      await enter(page);
      await expect.poll(() => focused(page)).toBe("Tide 1");
      await page.goBack();
      // not "All" further down, which leads there, too
      await expect.poll(() => focused(page)).toBe("Films");
      expect(await seen(page)).toBe(true);
      expect(await press(page, "Down", "Down")).toBe("Invented Film");
      await enter(page);
      await expect.poll(() => path(page)).toBe(`/watch/${IDS.film}`);
      await page.goBack();
      // not "Resume" at the top
      await expect.poll(() => focused(page)).toBe("Invented Film");
    });

    it("say at a list's end that the rest did not come, and ask again only when told to", async () => {
      many = 70;
      const page = await signedIn();
      await page.goto(`${base}/films`);
      await expect.poll(() => focused(page)).toBe("Tide 1");
      down = true;
      const asked = further;
      for (let i = 0; i < 12 && (await focused(page)) !== "Try again"; i++) {
        await press(page, "Down");
        await page.waitForTimeout(100);
      }
      await page.getByRole("button", { name: "Try again" }).waitFor();
      await expect.poll(() => press(page, "Down")).toBe("Try again");
      const tries = further;
      expect(tries).toBeGreaterThan(asked);
      await page.waitForTimeout(600);
      expect(further).toBe(tries);
      down = false;
      await enter(page);
      await page.getByText("Tide 70", { exact: true }).last().waitFor();
      await expect.poll(() => focused(page)).not.toBe("");
    });

    it("have a place on a page without a link in it, and a film that could not be looked up is asked for again", async () => {
      const page = await signedIn();
      const start = Date.now() - 86_400_000;
      const res = await player.internal.request("http://127.0.0.1:8091/internal/history", {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          users: Object.values(USERS).map(({ id, name }) => ({ id, name })),
          plays: [
            {
              ...{
                userId: USERS.ada.id,
                itemId: hex(0xdead),
                start,
                end: start + 5_000_000,
                exact: true,
                finished: true,
              },
              ...{ progress: null },
              title: { kind: "Movie", name: "Long Gone", year: 1999, seriesName: null, season: null, episode: null },
            },
          ],
          until: null,
        }),
      });
      expect(res.status).toBe(200);
      await page.goto(`${base}/history`);
      await page.getByText("Long Gone").first().waitFor();
      await expect.poll(() => focused(page)).toBe("Start");

      let tries = 0;
      await page.route(/\/api\/.*4711/, (route) => {
        tries++;
        return route.fulfill({ status: 502, json: { error: { code: "upstream", message: "down" } } });
      });
      await page.goto(`${base}/title/film/4711`);
      await expect.poll(() => focused(page), { timeout: 20_000 }).toBe("Try again");
      const before = tries;
      await enter(page);
      await expect.poll(() => tries).toBeGreaterThan(before);
    });

    it("pass a menu's button, go through its lines once it is open, and through a dialog", async () => {
      const page = await signedIn();
      await expect.poll(() => focused(page)).toBe("Resume");
      expect(await press(page, "Up", "Right", "Right", "Right", "Right")).toBe("Account of ada");
      expect(await press(page, "Down")).toBe("Resume");
      expect(await page.getByRole("menu").count()).toBe(0);
      await press(page, "Up", "Right", "Right", "Right", "Right");
      await enter(page);
      await page.getByRole("menu").waitFor();
      await expect.poll(() => focused(page)).toBe("English");
      expect(await press(page, "Down")).toBe("Deutsch");
      await page.getByRole("menuitem", { name: "About Loge" }).press("Enter");
      await page.getByRole("dialog").waitFor();
      await expect.poll(() => focused(page)).toBe("Close");
      expect(await press(page, "Down")).toMatch(/^Source code/);
      expect(await press(page, "Up")).toBe("Close");
      await enter(page);
      await expect.poll(() => focused(page)).toBe("Account of ada");
      if (name === "webkit") return; // there Tab goes to links only with a setting
      // with Tab one goes to a button, not past it: there an arrow opens the menu, also on a television
      await press(page, "Left");
      await page.keyboard.press("Tab");
      await press(page, "Down");
      await page.getByRole("menu").waitFor();
    });

    it("begin with the first press in a browser nobody knows for a television's", async () => {
      const page = await open();
      expect(await focused(page)).toBe("");
      expect(await press(page, "Down")).toBe("ada, with PIN");
      await enter(page);
      await expect.poll(() => focused(page)).toBe("field");
      await page.keyboard.type(USERS.ada.password);
      await enter(page);
      await expect.poll(() => focused(page)).toBe("Resume");
      expect(await seen(page)).toBe(true);
    });

    it.skipIf(name === spatial)("change nothing for a mouse, for Tab, in a field and in a menu", async () => {
      const page = await open({});
      await page.getByRole("button", { name: "Sign in with a login" }).click();
      const user = page.getByLabel("Name", { exact: false }).first();
      await user.fill("abc");
      await user.press("Home");
      expect(await press(page, "Right", "Down", "Up")).toBe("field");
      await page.reload();
      await page.getByRole("button", { name: "ada, with PIN" }).click();
      await page.getByLabel("PIN or password").fill(USERS.ada.password);
      await page.getByRole("button", { name: "Open", exact: true }).click();
      await page.getByRole("link", { name: "Resume" }).waitFor();
      await page.locator("header nav").getByRole("link", { name: "Films" }).click();
      await page.getByText("Tide 1", { exact: true }).last().waitFor();
      // as ever: the page has the focus, and the next Tab is in it
      await expect.poll(() => page.evaluate("document.activeElement.id")).toBe("main");
      if (name === "webkit") return; // there Tab goes to links only with a setting
      await page.keyboard.press("Tab");
      expect(await focused(page)).toBe("Newest");

      await page.locator("header nav").getByRole("link", { name: "Start" }).click();
      const card = page.getByRole("region", { name: "Continue watching" }).getByRole("link");
      await card.focus();
      await page.keyboard.press("Tab");
      expect(await focused(page)).toBe("Mark “Invented Film” as watched");
      // Tab has led to the menu's button: there an arrow opens it
      await page.getByRole("link", { name: "Search films and series" }).focus();
      await page.keyboard.press("Tab");
      expect(await focused(page)).toBe("Account of ada");
      await press(page, "Down");
      await page.getByRole("menu").waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "detached" });
      // with Shift, Ctrl or Alt they are the browser's
      await card.focus();
      await page.keyboard.press("Control+ArrowDown");
      await page.keyboard.press("Shift+ArrowDown");
      expect(await focused(page)).toBe("Invented Film");
    });

    it("keep a card above the bar at the bottom of a narrow window", async () => {
      const page = await signedIn({ userAgent: TV, viewport: { width: 390, height: 844 } });
      await expect.poll(() => focused(page)).toBe("Resume");
      const covered = () =>
        page.evaluate<boolean>(
          `document.activeElement.getBoundingClientRect().bottom > document.querySelector(".lg-tabbar").getBoundingClientRect().top`,
        );
      expect(await press(page, "Down", "Down")).toBe("Invented Film");
      expect(await covered()).toBe(false);
      expect(await press(page, "Down")).toBe("Invented Series");
      expect(await covered()).toBe(false);
    });

    it("leave a phone's page as it is", async () => {
      const page = await open({ viewport: { width: 390, height: 844 }, hasTouch: true });
      await page.getByRole("button", { name: "ada, with PIN" }).tap();
      await page.getByLabel("PIN or password").fill(USERS.ada.password);
      await page.getByRole("button", { name: "Open", exact: true }).tap();
      await page.getByRole("link", { name: "Resume" }).waitFor();
      await page.locator(".lg-tabbar").getByRole("link", { name: "Films" }).tap();
      await page.getByText("Tide 1", { exact: true }).last().waitFor();
      await expect.poll(() => focused(page)).toBe("");
      expect(await page.evaluate("scrollY")).toBe(0);
    });
  });
}
