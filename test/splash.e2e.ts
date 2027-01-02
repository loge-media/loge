// The page Loge's own window shows while Loge starts (scripts/desktop/files/splash.html), as the windows fill it in: the
// state replaces the placeholder, and lines of the launcher during a trial go to progress() (#84).
import { readFileSync } from "node:fs";
import { chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { proves, waitingFor } from "../src/desktop/update/handover.ts";
import { closeBrowser } from "./close-browser.ts";

const html = readFileSync(new URL("../scripts/desktop/files/splash.html", import.meta.url), "utf8");
/** As the windows serialize it: nothing in it can end the script. */
const filled = (state: object) => html.replace("/*STATE*/ null", JSON.stringify(state).replace(/</g, "\\u003c"));

let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await closeBrowser(browser);
});

async function open(state: object, locale = "en-US"): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 }, locale });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.clock.install();
  await page.setContent(filled(state));
  return { page, errors };
}
/** A line of the launcher, as the window passes it on. */
const progress = (page: Page, p: object) =>
  page.evaluate((line) => (globalThis as unknown as { progress: (l: object) => void }).progress(line), p);
const text = (page: Page, id: string) => page.locator(`#${id}`).textContent();
const shown = (page: Page, id: string) => page.locator(`#${id}`).isVisible();

it("says that a new version is checked, what it waits for, and for how long", async () => {
  const { page, errors } = await open({
    state: "checking",
    detail: "",
    version: "0.3.0",
    from: "0.2.2",
    elapsedMs: 0,
    leftMs: 810_000,
    waits: "Loge is starting",
  });
  expect(await text(page, "title")).toBe("Loge was updated to 0.3.0");
  expect(await text(page, "lead")).toContain("goes back to 0.2.2 by itself, with your settings and data");
  expect(await text(page, "now")).toBe("Loge is starting… 0:00");
  expect(await shown(page, "long")).toBe(false);
  expect(await shown(page, "again")).toBe(false);

  await page.clock.runFor(5000);
  expect(await text(page, "now")).toBe("Loge is starting… 0:05");
  await progress(page, {
    version: "0.3.0",
    from: "0.2.2",
    elapsedMs: 30_000,
    leftMs: 780_000,
    waits: "Jellyfin is starting",
  });
  expect(await text(page, "now")).toBe("Jellyfin is starting… 0:30");
  await progress(page, {
    version: "0.3.0",
    from: "0.2.2",
    elapsedMs: 40_000,
    leftMs: 770_000,
    waits: "Everything runs",
  });
  expect(await text(page, "now")).toBe("Checking that everything runs… 0:40");

  // past two minutes, also without a new line: it says that this is too long, and what happens then
  await page.clock.runFor(82_000);
  // it counts once a second, from its own start
  expect(await text(page, "now")).toMatch(/^Checking that everything runs… 2:0[12]$/);
  expect(await shown(page, "long")).toBe(true);
  expect(await text(page, "long")).toBe(
    "This takes longer than it should. If Loge 0.3.0 does not work, Loge goes back to 0.2.2 by itself in at most 12 minutes. " +
      "Please do not end or delete Loge meanwhile.",
  );
  await page.clock.runFor(690_000);
  expect(await text(page, "long")).toContain("in at most 1 minute.");
  expect(errors).toEqual([]);
});

it("a window that opens it with a late line counts on from there", async () => {
  const { page } = await open({
    state: "checking",
    detail: "",
    version: "0.3.0",
    from: "0.2.2",
    elapsedMs: 150_000,
    leftMs: 660_000,
    waits: "AIOStreams is loading",
  });
  expect(await text(page, "now")).toBe("AIOStreams is loading… 2:30");
  expect(await text(page, "long")).toContain("in at most 11 minutes");
});

it("has a screen reader say what changes, and not the clock", async () => {
  const trial = { version: "0.3.0", from: "0.2.2", elapsedMs: 0, leftMs: 810_000, waits: "Loge is starting" };
  const { page, errors } = await open({ state: "checking", detail: "", ...trial });
  // what a live region would announce: every change below one, but not in what is hidden from a screen reader
  await page.evaluate(() => {
    interface El {
      nodeType: number;
      parentElement: El | null;
      closest(s: string): El | null;
      ariaLive: string | null;
      hidden: boolean;
      textContent: string;
    }
    const g = globalThis as unknown as {
      document: { body: unknown };
      MutationObserver: new (f: (all: { target: El }[]) => void) => { observe(n: unknown, o: object): void };
      said: string[];
    };
    g.said = [];
    new g.MutationObserver((all) => {
      for (const { target } of all) {
        const at = target.nodeType === 1 ? target : target.parentElement;
        const live = at?.closest('[role="status"], [role="alert"]');
        if (!live || live.ariaLive === "off" || live.hidden || at?.closest('[aria-hidden="true"]')) continue;
        g.said.push(live.textContent);
      }
    }).observe(g.document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden"],
    });
  });
  const said = () => page.evaluate<string[]>("said.splice(0)");
  await page.clock.runFor(10_000);
  await progress(page, { ...trial, elapsedMs: 11_000, leftMs: 799_000 });
  await page.clock.runFor(5000);
  expect(await text(page, "now")).toMatch(/^Loge is starting… 0:1[56]$/);
  expect(await said()).toEqual([]);
  await progress(page, { ...trial, elapsedMs: 20_000, leftMs: 790_000, waits: "Jellyfin is starting" });
  expect(new Set(await said())).toEqual(new Set(["Jellyfin is starting…"]));
  // too long: said once, and not again whenever a minute is over
  await page.clock.runFor(105_000);
  expect(new Set(await said())).toEqual(new Set([await text(page, "long")]));
  const before = await text(page, "long");
  await page.clock.runFor(180_000);
  expect(await text(page, "long")).not.toBe(before);
  expect(await said()).toEqual([]);
  expect(errors).toEqual([]);
});

it("asks to move Loge first, calmly and without a button that changes nothing", async () => {
  for (const [locale, title, folder] of [
    ["en-US", "Move Loge to Applications first", "drag Loge into the Applications folder"],
    ["de-CH", "Zieh Loge zuerst in „Programme“", "zieh Loge im Finder in den Ordner „Programme“"],
  ] as const) {
    const { page, errors } = await open({ state: "misplaced", detail: "" }, locale);
    expect(await text(page, "title")).toBe(title);
    expect(await text(page, "lead")).toContain(folder);
    for (const id of ["again", "detail", "spin", "now", "long"]) expect(await shown(page, id), id).toBe(false);
    expect(errors).toEqual([]);
    await page.close();
  }
});

it("keeps the other states as they were", async () => {
  const starting = await open({ state: "starting", detail: "" });
  expect(await text(starting.page, "title")).toBe("Starting Loge");
  expect(await shown(starting.page, "now")).toBe(false);
  expect(await shown(starting.page, "spin")).toBe(true);
  await starting.page.clock.runFor(200_000);
  expect(await shown(starting.page, "long")).toBe(false);

  const failed = await open({ state: "failed", detail: "</script><b>jellyfin</b> exited" });
  expect(await text(failed.page, "title")).toBe("Loge did not start");
  expect(await text(failed.page, "detail")).toBe("</script><b>jellyfin</b> exited");
  expect(await shown(failed.page, "again")).toBe(true);
  expect(await shown(failed.page, "now")).toBe(false);
  expect(failed.errors).toEqual([]);

  const updating = await open({ state: "updating", detail: "0.2.2" });
  expect(await text(updating.page, "title")).toBe("Loge is being updated to 0.2.2");
  expect(await text(updating.page, "lead")).toContain("Your settings and data stay");
});

it("says on the way back that the settings and data are the earlier ones, not that they stay", async () => {
  for (const [locale, title, lead, wrong] of [
    ["en-US", "Loge goes back to 0.2.2", "with your settings and data as they were before the update", "stay"],
    ["de-CH", "Loge wechselt zurück auf 0.2.2", "mit deinen Einstellungen und Daten von vor dem Update", "bleiben"],
  ] as const) {
    const { page, errors } = await open({ state: "updating", detail: "0.2.2", back: true }, locale);
    expect(await text(page, "title")).toBe(title);
    expect(await text(page, "lead")).toContain(lead);
    expect(await text(page, "lead")).not.toContain(wrong);
    expect(await shown(page, "spin")).toBe(true);
    for (const id of ["again", "detail", "now", "long"]) expect(await shown(page, id), id).toBe(false);
    expect(errors).toEqual([]);
    await page.close();
  }
});

it("gives the reason of a way back in German, too", async () => {
  const trial = { state: "checking", detail: "", version: "0.3.0", from: "0.2.2", elapsedMs: 0, leftMs: 810_000 };
  const { page, errors } = await open({ ...trial, waits: "Loge is starting" }, "de-DE");
  // the reasons as they are made, with a clock that runs a second at each look
  const why = (services?: object) => {
    let t = 0;
    return proves({
      status: async () => (services ? ({ state: "running", services } as never) : undefined),
      now: () => t,
      pause: async () => {
        t += 1000;
      },
    });
  };
  const up = { jellyfin: "running", player: "running", aiostreams: "running" };
  const said: string[] = [];
  for (const reason of [
    await why({ ...up, jellyfin: "failed" }),
    await why({ ...up, player: "failed" }),
    await why({ ...up, aiostreams: "failed" }),
    await why({ ...up, jellyfin: "starting" }),
    await why(),
    "Loge did not start",
  ]) {
    await progress(page, { ...trial, waits: `It does not work here (${reason}). Loge goes back` });
    said.push(
      ((await text(page, "waits")) ?? "").replace(/^Es läuft hier nicht \((.*)\)\. Loge wechselt zurück…$/, "$1"),
    );
  }
  expect(said).toEqual([
    "Jellyfin läuft damit nicht",
    "der Player läuft damit nicht",
    "AIOStreams läuft damit nicht",
    "die Dienste waren nicht rechtzeitig bereit",
    "Loge hat sich gleich nach dem Start beendet",
    "Loge ist nicht gestartet",
  ]);
  expect(errors).toEqual([]);
});

it("speaks German on a German computer, and English on every other", async () => {
  const trial = { state: "checking", detail: "", version: "0.3.0", from: "0.2.2", elapsedMs: 0, leftMs: 810_000 };
  const { page, errors } = await open({ ...trial, waits: "Loge is starting" }, "de-CH");
  expect(await page.locator("html").getAttribute("lang")).toBe("de");
  expect(await text(page, "title")).toBe("Loge wurde auf 0.3.0 aktualisiert");
  expect(await text(page, "lead")).toContain("wechselt Loge von selbst zurück auf 0.2.2");
  expect(await text(page, "now")).toBe("Loge startet… 0:00");
  expect(await page.locator("#spin").getAttribute("aria-label")).toBe("Startet");
  // every line the launcher can say has its German one
  const up = { jellyfin: "running", player: "running", aiostreams: "running" };
  const lines = [
    waitingFor(undefined),
    ...Object.keys(up).map((id) => waitingFor({ state: "running", services: { ...up, [id]: "starting" } } as never)),
    waitingFor({ state: "running", services: up } as never),
  ];
  expect(new Set(lines).size).toBe(5);
  const said: string[] = [];
  for (const waits of [...lines, "It does not work here (jellyfin exited). Loge goes back"]) {
    await progress(page, { ...trial, waits });
    said.push((await text(page, "now")) ?? "");
  }
  expect(said).toEqual([
    "Loge startet… 0:00",
    "Jellyfin startet… 0:00",
    "Der Player startet… 0:00",
    "AIOStreams lädt… 0:00",
    "Prüft, ob alles läuft… 0:00",
    "Es läuft hier nicht (jellyfin exited). Loge wechselt zurück… 0:00",
  ]);
  await progress(page, { ...trial, elapsedMs: 150_000, leftMs: 60_000, waits: lines[0] });
  expect(await text(page, "long")).toContain("in höchstens 1 Minute von selbst zurück auf 0.2.2");
  expect(errors).toEqual([]);

  for (const [state, title] of [
    [{ state: "starting", detail: "" }, "Loge startet"],
    [{ state: "updating", detail: "" }, "Loge wird aktualisiert"],
    [{ state: "updating", detail: "0.3.0" }, "Loge wird auf 0.3.0 aktualisiert"],
    [{ state: "failed", detail: "jellyfin exited" }, "Loge ist nicht gestartet"],
    [{ state: "stopped", detail: "" }, "Loge wurde beendet"],
  ] as const) {
    const window = await open(state, "de-DE");
    expect(await text(window.page, "title")).toBe(title);
    expect(await text(window.page, "again")).toBe("Loge neu starten");
    expect(window.errors).toEqual([]);
    await window.page.close();
  }
  const french = await open({ state: "starting", detail: "" }, "fr-FR");
  expect(await text(french.page, "title")).toBe("Starting Loge");
  expect(await french.page.locator("html").getAttribute("lang")).toBe("en");
});
