// The page Loge's own window shows while Loge starts (scripts/desktop/files/splash.html), as the windows fill it in: the
// state replaces the placeholder, and lines of the launcher during a trial go to progress() (#84).
import { readFileSync } from "node:fs";
import { chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";

const html = readFileSync(new URL("../scripts/desktop/files/splash.html", import.meta.url), "utf8");
/** As the windows serialize it: nothing in it can end the script. */
const filled = (state: object) => html.replace("/*STATE*/ null", JSON.stringify(state).replace(/</g, "\\u003c"));

let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

async function open(state: object): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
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
});
