// The panel's Doctor page, built, against synthetic API answers: layout on a phone and a desktop, fixes only after the
// person picks and confirms one, errors and a second try, and the support report to copy.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/panel/server.ts";
import { closeBrowser } from "./close-browser.ts";

const at = "2026-12-21T12:00:00Z";
const check = (name: string, area: string, ok: boolean, more: Record<string, unknown> = {}) => ({
  name,
  area,
  ok,
  detail: `${name} detail ${"long/".repeat(ok ? 2 : 30)}`,
  ...more,
});
const diagnosis = (prowlarrOk = false) => ({
  at,
  version: "1.0.0",
  checks: [
    check("Docker", "system", true),
    check("Data folder", "permissions", true),
    check("Storage", "storage", false, { fix: { kind: "page", to: "/storage" } }),
    check("Service jellyfin", "services", true),
    check(
      "Service prowlarr",
      "services",
      prowlarrOk,
      prowlarrOk ? {} : { fix: { kind: "restart", service: "prowlarr" } },
    ),
    check("Service radarr", "services", false, { fix: { kind: "apply" } }),
    check("Adopted sonarr", "services", false, { fix: { kind: "page", to: "/adopt" } }),
    check("Sources", "sources", true),
    check("Job debrid-account", "accounts", true, { unknown: true, fix: { kind: "job", job: "debrid-account" } }),
    check("Playback test", "playback", true, { unknown: true, fix: { kind: "test" } }),
    check("Last run", "runs", false, { fix: { kind: "apply" } }),
    // a run may fail the same step twice: each row is its own
    check("Last run: prowlarr / indexers", "sources", false, { fix: { kind: "apply" } }),
    check("Last run: prowlarr / indexers", "sources", false, { fix: { kind: "apply" } }),
  ],
  report:
    "Loge support report\nLoge 1.0.0, 2026-12-21 12:00 UTC: 4 of 11 checks failed\n\n## Services\n[FAILED] Service radarr: …",
});
const answers = (): Record<string, unknown> => ({
  "GET /api/state": { admin: true, user: "admin", version: "1.0.0", setupDone: true },
  "GET /api/config": {
    config: { mode: "hybrid", content: ["movies"], plugins: ["core", "downloads"], sources: {}, adopt: {} },
    setupDone: true,
    secrets: {},
  },
  "GET /api/doctor": diagnosis(),
  "POST /api/services/prowlarr/restart": { ok: true },
  "POST /api/jobs/debrid-account/run": { status: "ok", detail: "premium until 2027-03-01" },
  "POST /api/apply": { started: true, id: "run-1" },
  "GET /api/run": { running: null, id: null, last: null },
  "GET /api/hardware": { gpus: [], nvidia: {}, options: ["vaapi"], notes: [] },
  "GET /api/browse": { path: "/srv/media", exists: true, dirs: [] },
});

const dir = mkdtempSync(join(tmpdir(), "loge-doctor-e2e-"));
let browser: Browser;
let server: ReturnType<typeof serve>;
let url = "";
beforeAll(async () => {
  const { app } = await createApp(dir);
  server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test server port");
  url = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
});
afterAll(async () => {
  await closeBrowser(browser);
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A page whose API answers come from `api`; a function value answers per request (status and body). */
async function open(width: number, api: Record<string, unknown> = answers()) {
  const context = await browser.newContext({ viewport: { width, height: 800 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: url });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const seen: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/status of (4|5)\d\d/.test(m.text()) && errors.push(m.text()));
  await page.route("**/api/**", (route) => {
    const key = `${route.request().method()} ${new URL(route.request().url()).pathname}`;
    seen.push(key);
    const a = api[key];
    if (typeof a === "function") {
      const [status, json] = (a as () => [number, unknown])();
      return route.fulfill({ status, json });
    }
    return a !== undefined
      ? route.fulfill({ json: a })
      : route.fulfill({ status: 404, json: { error: `no fixture for ${key}` } });
  });
  return { page, api, seen, errors };
}
const overflow = (page: Page) =>
  page.evaluate<number>("document.documentElement.scrollWidth - document.documentElement.clientWidth");
const row = (page: Page, name: string) => page.locator(`[data-check="${name}"]`);
const posts = (seen: string[]) => seen.filter((s) => s.startsWith("POST "));

it.concurrent.each([320, 390, 1280])("shows the checks by area without sideways scrolling at %i px", async (width) => {
  const { page, errors } = await open(width);
  await page.goto(`${url}/doctor`);
  await row(page, "Service radarr").waitFor();
  expect(await page.locator("h1").count()).toBe(1);
  expect(await page.locator("h1").textContent()).toBe("Doctor");
  expect(await overflow(page)).toBe(0);
  expect(await page.locator("#main-nav a.on").textContent()).toBe("Doctor");
  // failed areas are open, the fine ones closed
  expect(await page.locator("#area-services").getAttribute("open")).not.toBeNull();
  expect(await page.locator("#area-storage").getAttribute("open")).not.toBeNull();
  expect(await page.locator("#area-accounts").getAttribute("open")).toBeNull();
  // failed first within an area
  expect(await page.locator("#area-services [data-check] b").first().textContent()).toBe("Download search (Prowlarr)");
  await page.locator("#report summary").click();
  expect(await overflow(page)).toBe(0);
  expect(errors).toEqual([]);
  await page.context().close();
});

it("runs a fix only after it is picked and confirmed, then checks again", async () => {
  const { page, api, seen } = await open(390);
  await page.goto(`${url}/doctor`);
  await row(page, "Service prowlarr").locator("button.fix").click();
  await page.getByText("Loge restarts Download search (Prowlarr).").waitFor();
  // cancelled: nothing ran
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(posts(seen)).toEqual([]);
  expect(await page.locator(".confirm").count()).toBe(0);

  await row(page, "Service prowlarr").locator("button.fix").click();
  api["GET /api/doctor"] = diagnosis(true);
  const asked = seen.filter((s) => s === "GET /api/doctor").length;
  await page.locator("#fix-run").click();
  await page.getByText("Download search (Prowlarr) was restarted.").waitFor();
  expect(posts(seen)).toEqual(["POST /api/services/prowlarr/restart"]);
  // after a moment for the service to come up, the checks run again
  await expect.poll(() => seen.filter((s) => s === "GET /api/doctor").length, { timeout: 8000 }).toBeGreaterThan(asked);
  await expect.poll(() => row(page, "Service prowlarr").locator("button.fix").count(), { timeout: 8000 }).toBe(0);

  // a job is offered for a check that has not run yet; its answer is shown
  await page.locator("#area-accounts summary").click();
  await row(page, "Job debrid-account").locator("button.fix").click();
  await page.locator("#fix-run").click();
  await page.getByText("The job ran: ok, premium until 2027-03-01.").waitFor();
  expect(posts(seen)).toEqual(["POST /api/services/prowlarr/restart", "POST /api/jobs/debrid-account/run"]);
  await page.context().close();
});

it("opens a page for a fix that is set up there, and follows an Apply on its page", async () => {
  const { page, seen } = await open(1280);
  await page.goto(`${url}/doctor`);
  // the user's own container: only the page where it is set up, never a restart
  expect(await row(page, "Adopted sonarr").locator("button").count()).toBe(0);
  await row(page, "Storage").locator("a.fix").click();
  await page.waitForURL("**/storage");
  expect(posts(seen)).toEqual([]);

  await page.goto(`${url}/doctor`);
  await row(page, "Service radarr").locator("button.fix").click();
  await page.getByText(/Containers you adopted are not started, stopped or recreated/).waitFor();
  await page.locator("#fix-run").click();
  await page.waitForURL("**/apply");
  expect(posts(seen)).toEqual(["POST /api/apply"]);
  await page.context().close();
});

it("opens the confirmation of one row only, also when two rows share a name", async () => {
  const { page, seen } = await open(390);
  await page.goto(`${url}/doctor`);
  const twins = page.locator('[data-check="Last run: prowlarr / indexers"]');
  await twins.first().waitFor();
  expect(await twins.count()).toBe(2);
  await twins.first().locator("button.fix").click();
  expect(await page.locator(".confirm").count()).toBe(1);
  expect(await twins.nth(1).locator("button.fix").getAttribute("aria-expanded")).toBe("false");
  // another fix picked: the first confirmation closes
  await row(page, "Service prowlarr").locator("button.fix").click();
  expect(await page.locator(".confirm").count()).toBe(1);
  await page.getByText("Loge restarts Download search (Prowlarr).").waitFor();
  expect(posts(seen)).toEqual([]);
  await page.context().close();
});

it("says when the checks or a fix fail, and works on the second try", async () => {
  let doctorFails = true;
  let restartFails = true;
  const api = answers();
  api["GET /api/doctor"] = () => (doctorFails ? [500, { error: "Docker did not answer" }] : [200, diagnosis()]);
  api["POST /api/services/prowlarr/restart"] = () =>
    restartFails ? [409, { error: "a run is in progress" }] : [200, { ok: true }];
  const { page } = await open(390, api);
  await page.goto(`${url}/doctor`);
  await page.getByText(/The checks did not finish: Docker did not answer/).waitFor();
  doctorFails = false;
  await page.locator("#doctor-again").click();
  await row(page, "Service prowlarr").waitFor();
  expect(await page.getByText(/The checks did not finish/).count()).toBe(0);

  await row(page, "Service prowlarr").locator("button.fix").click();
  await page.locator("#fix-run").click();
  await page.getByText("The fix did not run: a run is in progress").waitFor();
  restartFails = false;
  await page.locator("#fix-run").click();
  await page.getByText("Download search (Prowlarr) was restarted.").waitFor();
  expect(await page.getByText("The fix did not run").count()).toBe(0);
  await page.context().close();
});

it("copies the support report as the server wrote it", async () => {
  const { page } = await open(1280);
  await page.goto(`${url}/doctor`);
  await page.locator("#report summary").click();
  expect(await page.locator("#report-text").textContent()).toBe(diagnosis().report);
  await page.locator("#report-copy").click();
  await page.getByRole("button", { name: "Copied" }).waitFor();
  expect(await page.evaluate("navigator.clipboard.readText()")).toBe(diagnosis().report);
  await page.context().close();
});

it("says on every page that a new container would start empty, until it is hidden (#8)", async () => {
  const api = answers();
  api["GET /api/state"] = { ...(api["GET /api/state"] as object), unnamedVolume: true };
  const { page, errors } = await open(1280, api);
  await page.goto(`${url}/doctor`);
  const note = page.locator("#unnamed-volume");
  await note.waitFor();
  expect(await note.textContent()).toContain("-v loge-data:/data");
  await page.setViewportSize({ width: 360, height: 800 });
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await note.getByRole("button", { name: "Hide for now" }).click();
  await note.waitFor({ state: "detached" });
  await page.reload();
  await row(page, "Service radarr").waitFor();
  expect(await note.count()).toBe(0);
  expect(errors).toEqual([]);
  await page.context().close();
});
