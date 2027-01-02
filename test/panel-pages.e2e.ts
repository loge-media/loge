// The built panel after setup, on a phone and a desktop, with synthetic API answers: layout and the page-level
// behaviour the wizard suite does not reach.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { type Browser, chromium, type Locator, type Page } from "playwright";
import { encode } from "uqr";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/panel/server.ts";
import { closeBrowser } from "./close-browser.ts";
import { olderBrowser } from "./fakes/older-browser.ts";

const at = "2026-01-02T03:04:05Z";
const service = (id: string, more = {}) => ({
  id,
  plugin: "downloads",
  wanted: true,
  state: "running",
  status: "Up 3 days",
  image: `registry.example/fixture/${id}:1.0`,
  port: 8096,
  healthy: true,
  link: { service: id, title: id },
  tailnet: null,
  open: null,
  adopted: false,
  ...more,
});
const last = (failed = 0) => ({
  id: "run-0",
  kind: "apply",
  at,
  seconds: 1,
  changed: 0,
  failed,
  results: [{ service: "radarr", step: "health", status: failed ? "failed" : "ok", detail: "x".repeat(120) }],
});
const answers = (): Record<string, unknown> => ({
  "GET /api/state": { admin: true, user: "admin", version: "1.0.0", setupDone: true },
  "GET /api/config": {
    config: { mode: "download", content: ["movies"], plugins: ["core", "downloads"], sources: {}, adopt: {} },
    setupDone: true,
    secrets: {},
    touched: [
      "storage",
      "access",
      "hardware",
      "content",
      "mode",
      "plugins",
      "presets",
      "sources",
      "timezone",
      "locale",
      "adopt",
    ],
    rev: 1,
  },
  "PUT /api/config": { valid: true },
  "GET /api/services": [
    service("radarr"),
    ...["a", "b", "c", "d", "e"].map((x) => service(`fixture-${x}`)),
    service("prowlarr", { state: "exited", status: "Exited (1) 4 minutes ago" }),
  ],
  "GET /api/services/radarr/logs": { logs: `line ${"long/".repeat(80)}` },
  "GET /api/jobs": [
    {
      id: "refresh",
      title: "Refresh catalogs",
      plugin: "core",
      everyMinutes: 720,
      last: { status: "failed", at, detail: `http://fixture.example/${"path/".repeat(20)} answered 503` },
      next: "2026-01-02T03:19:05Z",
    },
  ],
  "GET /api/apps-login": { user: "admin", password: "fixture" },
  "GET /api/run": { running: null, id: null, last: last(1) },
  "GET /api/run/logs": [],
  "GET /api/hardware": { gpus: [], nvidia: {}, options: ["vaapi"], notes: [] },
  "GET /api/browse": { path: "/srv/media", exists: true, dirs: ["Movies"] },
  "GET /api/storage/host": { synology: false },
  "GET /api/storage/suggest": { media: "/srv/media", root: null },
  "POST /api/access/tailscale": { found: false, ok: false, entries: [], conflicts: [] },
  "GET /api/profiles": {
    list: [],
    home: true,
    pinMin: 4,
    passwordMin: 8,
    newTitles: true,
    ownSeerr: false,
    player: true,
    hidden: false,
    pending: false,
  },
  "GET /api/access/front": { taken: [], proxy: null, lan: null },
  "GET /api/access/targets": [
    { key: "jellyfin", title: "Jellyfin", port: 8096, host: "watch" },
    { key: "panel", title: "Loge panel", port: 8080, host: "loge" },
  ],
  "GET /api/access/discovery": null,
  "GET /api/access/app": null,
  "GET /api/adopt": { found: [], configured: {}, suggested: {}, add: [], changes: [], problems: [] },
  "POST /api/adopt/check": { found: [], configured: {}, suggested: {}, add: [], changes: [], problems: [] },
  "GET /api/catalog/indexers": [],
  "GET /api/update": {
    current: "1.0.0",
    image: "registry.example/fixture/loge:1.0.0",
    inContainer: true,
    check: { at },
    plan: null,
    history: [{ at, kind: "update", from: "0.9.0", to: "1.0.0", status: "failed", detail: "x".repeat(120) }],
    rollback: { version: "0.9.0", since: at },
    running: null,
    swapping: false,
    checking: false,
  },
});

const dir = mkdtempSync(join(tmpdir(), "loge-pages-"));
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
  // a name of its own for this server: on localhost a page says nothing about plain http
  browser = await chromium.launch({ args: ["--host-resolver-rules=MAP box.example.org 127.0.0.1"] });
});
afterAll(async () => {
  await closeBrowser(browser);
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function open(width: number, api = answers()) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  page.setDefaultTimeout(8000);
  const seen: string[] = [];
  await page.route("**/api/**", (route) => {
    const key = `${route.request().method()} ${new URL(route.request().url()).pathname}`;
    seen.push(key);
    return key in api
      ? route.fulfill({ json: api[key] })
      : route.fulfill({ status: 404, json: { error: `no fixture for ${key}` } });
  });
  return { page, api, seen };
}
const overflow = (page: Page) =>
  page.evaluate<number>("document.documentElement.scrollWidth - document.documentElement.clientWidth");

/** The pixels of a code, read back from the page, and those a text has. */
async function pixels(code: Locator) {
  const size = Number((await code.getAttribute("viewBox"))?.split(" ")[2]);
  const d = await code.locator("path").getAttribute("d");
  const on = new Set((d ?? "").match(/M\d+ \d+/g));
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => on.has(`M${x} ${y}`)));
}
const is = (text: string) => encode(text, { ecc: "M", border: 4 }).data;

const PAGES = "services sources start storage access hardware language profiles adopt apply test updates".split(" ");

it.concurrent.each([
  [320, "a browser of today"],
  [390, "a browser of today"],
  [1280, "a browser of today"],
  [1280, "the oldest browsers the build is made for"],
])("shows every page with one heading and no sideways scrolling at %i px, in %s", async (width, which) => {
  const { page } = await open(width);
  if (which.startsWith("the oldest")) await page.addInitScript(await olderBrowser("web/vite.config.ts"));
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // the CSP allows no inline styles and no data: URLs; a violation only shows up here
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  for (const path of PAGES) {
    await page.goto(`${url}/${path}`);
    await page.locator("h1").waitFor();
    await page.waitForLoadState("networkidle");
    expect(await page.locator("h1").count(), path).toBe(1);
    expect(await overflow(page), path).toBe(0);
    // AGPL-3.0 §13: every page names the source of the version that runs
    const source = page.locator("footer").getByRole("link", { name: "Source code of this version (AGPL-3.0)" });
    expect(await source.getAttribute("href"), path).toMatch(
      /^https:\/\/github\.com\/loge-media\/loge(\/tree\/[0-9a-f]{40})?$/,
    );
    if (path !== "services" && path !== "updates" && path !== "sources") {
      // the settings tab of this page is on screen, also when the tabs are wider than the phone
      const tab = await page.locator(".tabs a.on").boundingBox();
      expect(tab && tab.x >= 0 && tab.x + tab.width <= width, path).toBe(true);
    }
  }
  expect(errors).toEqual([]);
  await page.close();
});

it("keeps the current settings tab in view when the font arrives late, but not against the user", async () => {
  // how far the current tab is from where it belongs: the middle, or as near as the strip scrolls
  const off = `(() => {
    const strip = document.querySelector(".tabs"), at = strip.querySelector(".on");
    const middle = at.offsetLeft - (strip.clientWidth - at.offsetWidth) / 2;
    return Math.abs(strip.scrollLeft - Math.max(0, Math.min(middle, strip.scrollWidth - strip.clientWidth)));
  })()`;
  for (const [path, moved] of [
    ["language", false],
    ["test", false],
    ["test", true],
  ] as const) {
    const { page } = await open(320);
    let deliver = () => {};
    const font = new Promise<void>((r) => {
      deliver = r;
    });
    await page.route("**/*.woff2", async (route) => {
      await font;
      await route.continue();
    });
    await page.goto(`${url}/${path}`);
    await page.locator(".tabs a.on").waitFor();
    expect(await page.evaluate("document.fonts.status"), path).toBe("loading");
    if (moved) await page.evaluate("document.querySelector('.tabs').scrollLeft = 40");
    deliver();
    await page.evaluate("document.fonts.ready.then(() => undefined)");
    await page.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    if (moved) expect(await page.evaluate("document.querySelector('.tabs').scrollLeft")).toBe(40);
    else expect(await page.evaluate<number>(off), path).toBeLessThanOrEqual(1);
    await page.close();
  }
});

it("opens a service's log under its own row and keeps the navigation on screen", async () => {
  const { page } = await open(390);
  await page.goto(`${url}/services`);
  await page.locator("#svc-radarr .logs-btn").click();
  await page.locator("#svc-radarr + .logs #logtext").waitFor();
  // the role first, the project's name after it (#75)
  expect(await page.locator("#svc-radarr .name b").textContent()).toBe("Film downloads (Radarr)");
  expect(await page.locator("#svc-stats").textContent()).toContain("Download search (Prowlarr)");
  expect(await overflow(page)).toBe(0);
  await page.getByText("Exited (1) 4 minutes ago").waitFor();
  await page.evaluate("scrollTo(0, 600)");
  const nav = await page.locator("#main-nav").boundingBox();
  expect(nav && nav.y >= 0 && nav.y < 20).toBe(true);
  await page.locator("#svc-radarr .logs-btn").click();
  expect(await page.locator(".logs").count()).toBe(0);
  await page.close();
});

it("keeps a space between the services and the card below them, and below the buttons on Doctor", async () => {
  const { page, api } = await open(1280);
  api["GET /api/config"] = {
    ...(api["GET /api/config"] as object),
    config: {
      mode: "download",
      content: ["movies"],
      plugins: ["core", "downloads"],
      storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
      sources: {},
    },
  };
  api["GET /api/services"] = [service("jellyfin"), service("radarr")];
  api["GET /api/doctor"] = { at, version: "1.0.0", checks: [], report: "" };
  const gap = async (above: string, below: string) => {
    const [a, b] = await Promise.all([page.locator(above).boundingBox(), page.locator(below).boundingBox()]);
    return a && b ? b.y - (a.y + a.height) : undefined;
  };
  await page.goto(`${url}/services`);
  await page.locator(".rows.services + .card").waitFor();
  expect(await gap(".rows.services", ".rows.services + .card")).toBeGreaterThanOrEqual(12);
  await page.goto(`${url}/doctor`);
  await page.locator("#doctor-stats").waitFor();
  expect(await gap(".row:has(#doctor-again)", "#doctor-stats")).toBeGreaterThanOrEqual(12);
  await page.close();
});

it("saves a service's log and the logs of the last runs as files", async () => {
  const { page, api } = await open(390);
  const name = "2026-01-02T03-04-05-000Z-apply.log";
  api["GET /api/run"] = { running: null, id: null, last: { ...last(1), log: name } };
  api["GET /api/run/logs"] = [
    { name, kind: "apply", at, size: 10 },
    { name: "2026-01-01T03-04-05-000Z-test.log", kind: "test", at, size: 10 },
  ];
  api[`GET /api/run/logs/${name}`] = "[   0s] apply started";
  const saved = async (button: string) => {
    const [file] = await Promise.all([page.waitForEvent("download"), page.locator(button).click()]);
    return file.suggestedFilename();
  };
  await page.goto(`${url}/services`);
  await page.locator("#svc-radarr .logs-btn").click();
  expect(await saved("#log-download")).toMatch(/^loge-radarr-\d{4}-\d\d-\d\d-\d{4}\.log$/);
  expect(await page.locator("#log-copy").count()).toBe(1); // 127.0.0.1 counts as secure
  expect(await overflow(page)).toBe(0);
  await page.goto(`${url}/apply`);
  expect(await saved("#run-log")).toBe(`loge-${name}`);
  await page.locator("#older-logs summary").click();
  expect(await page.locator("#older-logs li").count()).toBe(1);
  // one that is gone says so
  await page.locator("#older-logs li button").click();
  await page.getByText("no fixture for").waitFor();
  expect(await overflow(page)).toBe(0);
  await page.close();
});

it("an indexer unticked on Sources says what becomes of it, and can be ticked again", async () => {
  const { page, api } = await open(390);
  const cfg = api["GET /api/config"] as { config: object };
  cfg.config = { ...cfg.config, sources: { indexers: ["ours", "kept"], streamAddons: [] } };
  const def = { description: "", privacy: "public", protocol: "torrent", language: "en-US", fit: true, fields: [] };
  api["GET /api/catalog/indexers"] = [
    { ...def, name: "ours", title: "Fixture one", installed: true, byLoge: true },
    { ...def, name: "kept", title: "Fixture two", installed: true, byLoge: false },
    { ...def, name: "theirs", title: "Fixture three", installed: true, byLoge: false },
  ];
  await page.goto(`${url}/sources`);
  const row = (title: string) => page.locator("#indexers li", { hasText: title });
  await row("Fixture one").locator("input").uncheck();
  await row("Fixture one").getByText("removed from Prowlarr with the next Apply").waitFor();
  await row("Fixture two").locator("input").uncheck();
  await row("Fixture two").getByText("stays in Prowlarr").waitFor();
  await row("Fixture one").locator("input").check();
  expect(await row("Fixture one").textContent()).toContain("· in Prowlarr");
  // the user's own, never picked here: shown, not Loge's to change
  expect(await row("Fixture three").locator("input").isDisabled()).toBe(true);
  expect(await row("Fixture three").locator("input").isChecked()).toBe(true);
  expect(await overflow(page)).toBe(0);
  await page.close();
});

it("says when a failed job is tried again", async () => {
  const { page, api } = await open(390);
  const [job] = api["GET /api/jobs"] as object[];
  const soon = new Date(Date.now() + 9 * 60_000).toISOString();
  api["GET /api/jobs"] = [
    { ...job, id: "soon", next: soon },
    { ...job, id: "due" },
    { ...job, id: "fine", last: { status: "ok", at }, next: soon },
  ];
  await page.goto(`${url}/services`);
  expect(await page.locator("#job-soon .next-try").textContent()).toMatch(/^next try .*\d\d:\d\d/);
  expect(await page.locator("#job-due .next-try").textContent()).toBe("next try in a moment");
  expect(await page.locator("#job-fine .next-try").count()).toBe(0);
  expect(await overflow(page)).toBe(0);
  await page.close();
});

it("centres the folder picker, and leads from a saved page to Apply", async () => {
  const { page } = await open(1280);
  await page.goto(`${url}/storage`);
  await page.locator("#browse").click();
  const box = await page.locator("dialog.picker").boundingBox();
  if (!box) throw new Error("no folder picker");
  expect(Math.abs(box.x + box.width / 2 - 640)).toBeLessThan(12);
  expect(box.y).toBeGreaterThan(40);
  await page.goto(`${url}/start`);
  await page.locator("#save").click();
  await page.locator("#to-apply").click();
  await page.waitForURL("**/apply");
  await page.close();
});

it("ticks Loge's player in a new setup only", async () => {
  const { page, api } = await open(1280);
  const { config, ...rest } = structuredClone(api["GET /api/config"]) as {
    config: Record<string, unknown>;
    touched: string[];
  };
  const visit = async (plugins: string[], more: object) => {
    api["GET /api/config"] = { ...rest, config: { ...config, mode: "hybrid", plugins }, ...more };
    await page.goto(`${url}/start`);
    return Promise.all(["player", "requests"].map((id) => page.locator(`#plugin-${id}`).isChecked()));
  };
  const untouched = rest.touched.filter((x) => x !== "plugins");
  // the first visit of a new setup, where "core" is the config's own default
  expect(await visit(["core"], { setupDone: false, touched: untouched })).toEqual([true, true]);
  // saved without it: in an installation, in its setup, and in a loge.yaml written by hand
  expect(await visit(["core", "downloads", "streaming", "requests"], {})).toEqual([false, true]);
  expect(await visit(["core", "downloads", "streaming", "requests"], { setupDone: false })).toEqual([false, true]);
  expect(await visit(["core"], {})).toEqual([false, false]);
  await page.locator("#network-note summary").click();
  await page.locator("#network-note").getByText("once a day").waitFor();
  await page.close();
});

it("links the Synology guide where Loge runs on a Synology, whatever the path looks like", async () => {
  const { page, api } = await open(390);
  const guide = page.locator("#synology-guide");
  const known = () => page.waitForResponse("**/api/storage/host");
  // not a Synology, and a Docker that does not say (the panel's own answer is then an error)
  for (const answer of [{ synology: false }, undefined]) {
    if (answer) api["GET /api/storage/host"] = answer;
    else delete api["GET /api/storage/host"];
    await Promise.all([known(), page.goto(`${url}/storage`)]);
    await page.locator("#media").fill("/volume1/Media");
    expect(await guide.count()).toBe(0);
    expect(await page.locator(".notice.error").count()).toBe(0);
  }
  // a Synology: before any path is there, for the folder on this host only
  api["GET /api/storage/host"] = { synology: true };
  api["GET /api/storage/suggest"] = { media: null, root: "/volume1" };
  await page.goto(`${url}/storage`);
  await guide.waitFor();
  expect(await page.locator("#media").inputValue()).toBe("");
  expect(await guide.getAttribute("href")).toMatch(/\/docs\/synology\.md$/);
  expect(await overflow(page)).toBe(0);
  await page.locator('input[name="kind"][value="smb"]').check();
  expect(await guide.count()).toBe(0);
  await page.close();
});

it("an update with failed steps says so and offers to apply again", async () => {
  const { page, api, seen } = await open(390);
  const plan = { at, kind: "update", from: "0.9.0", to: "1.0.0", log: [], done: at, result: { changed: 3, failed: 2 } };
  const failed = { ...plan, status: "failed", swapped: true, detail: "Loge 1.0.0 runs, but 2 steps failed." };
  api["GET /api/update"] = { ...(api["GET /api/update"] as object), plan: failed, history: [failed] };
  api["POST /api/apply"] = { started: true, id: "run-1" };
  await page.goto(`${url}/updates`);
  await page.locator("#progress").getByText("2 steps failed").waitFor();
  expect(await page.locator("#rollback").isVisible()).toBe(true);
  await page.locator("#again").click();
  await expect.poll(() => seen).toContain("POST /api/apply");
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  // the same page after a swap that never happened: nothing to apply
  api["GET /api/update"] = { ...(api["GET /api/update"] as object), plan: { ...failed, swapped: undefined } };
  await page.goto(`${url}/updates`);
  await page.locator("#progress").waitFor();
  expect(await page.locator("#again").count()).toBe(0);
  await page.close();
});

it("says how to update a Loge that runs under Compose, and offers no button for it", async () => {
  const { page, api } = await open(390);
  const compose = { project: "media", service: "loge", files: "/srv/stacks/media/compose.yml", swapped: false };
  const latest = { version: "1.1.0", image: "registry.example/fixture/loge:1.1.0", changes: [] };
  const update = { ...(api["GET /api/update"] as object), check: { at, latest } };
  api["GET /api/update"] = { ...update, compose };
  await page.goto(`${url}/updates`);
  const steps = page.locator("#by-compose");
  await steps.getByText("registry.example/fixture/loge:1.1.0").waitFor();
  await steps.getByText("/srv/stacks/media/compose.yml").waitFor();
  expect(await page.locator("#update").count()).toBe(0);
  expect(await page.locator("#compose-swapped").count()).toBe(0);
  expect(await overflow(page)).toBe(0);
  // one that an earlier release swapped from the panel: its Compose file still names the older image
  api["GET /api/update"] = { ...update, compose: { ...compose, swapped: true } };
  await page.goto(`${url}/updates`);
  await steps.locator("#compose-swapped").waitFor();
  await page.locator("#rollback-compose").waitFor();
  expect(await page.getByText("registry.example/fixture/loge:1.0.0").count()).toBe(1);
  // and with nothing newer to move to, the file should name the present one
  api["GET /api/update"] = { ...update, check: { at }, compose: { ...compose, swapped: true } };
  await page.goto(`${url}/updates`);
  await page.locator("#compose-swapped").getByText("registry.example/fixture/loge:1.0.0").waitFor();
  await page.locator("#rollback-compose").waitFor();
  expect(await overflow(page)).toBe(0);
  // without Compose everything is as before
  api["GET /api/update"] = { ...update, compose: null };
  await page.goto(`${url}/updates`);
  await page.locator("#update").waitFor();
  expect(await page.locator("#by-compose, #compose-swapped, #rollback-compose").count()).toBe(0);
  await page.close();
});

it("says that it looks for finished releases only, on a Loge that is none, and how to go on by hand", async () => {
  const { page, api } = await open(390);
  const update = api["GET /api/update"] as object;
  const show = async (current: string, tag: string, more: object = {}) => {
    api["GET /api/update"] = { ...update, current, image: `registry.example/fixture/loge${tag}`, ...more };
    await page.goto(`${url}/updates`);
    await page.locator("#uptodate").waitFor();
    expect(await overflow(page)).toBe(0);
    return page.locator("#uptodate").textContent();
  };
  const hand = page.locator("#by-hand");
  const compose = { project: "media", service: "controller", files: "/srv/stacks/media/compose.yml", swapped: false };

  // the quick start before the first release: the version is nobody's release
  expect(await show("0.2.2", ":latest", { compose })).toBe("No newer release found.");
  await hand.getByText("None is newer than this Loge 0.2.2").waitFor();
  await hand.getByText("docker compose pull controller").waitFor();
  expect(await show("0.2.2", ":edge")).toBe("No newer release found.");
  await hand.getByText("docker pull registry.example/fixture/loge:edge").waitFor();
  // a name without a tag is Docker's "latest"
  await show("0.2.2", "");
  await hand.getByText("image tag latest").waitFor();

  // a test version: its tag never moves, so pulling it again would bring nothing
  expect(await show("0.3.0-rc.1", ":0.3.0-rc.1", { compose })).toBe("No newer release found.");
  await hand.getByText("It is a test version.").waitFor();
  await hand.getByText("/srv/stacks/media/compose.yml").waitFor();
  expect(await hand.getByText("pull").count()).toBe(0);
  // the finished release is offered to it as to any other
  const latest = { version: "0.3.0", image: "registry.example/fixture/loge:0.3.0", changes: [] };
  api["GET /api/update"] = { ...(api["GET /api/update"] as object), compose: null, check: { at, latest } };
  await page.goto(`${url}/updates`);
  await page.locator("#update").getByText("Update to 0.3.0").waitFor();
  expect(await hand.count()).toBe(0);

  await show("0.2.2", `@sha256:${"a".repeat(64)}`);
  await hand.getByText("no version number in the name").waitFor();

  // a release is up to date, and a check that failed is neither
  expect(await show("1.0.0", ":1.0.0")).toBe("Loge is up to date.");
  expect(await hand.count()).toBe(0);
  expect(await show("1.0.0", ":1.0.0", { check: { at, error: "no answer" } })).toBe("The last check did not work.");
  await page.close();
});

it("asks before a rollback", async () => {
  const { page, seen } = await open(1280);
  await page.goto(`${url}/updates`);
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.dismiss();
  });
  await page.locator("#rollback").click();
  expect(asked).toMatch(/0\.9\.0/);
  expect(seen).not.toContain("POST /api/update/rollback");
  await page.close();
});

it("downloads a backup with the password, and says what is missing or wrong", async () => {
  const { page } = await open(390);
  let right = false;
  await page.route("**/api/backup", (route) =>
    right
      ? route.fulfill({
          contentType: "application/gzip",
          headers: {
            "content-disposition": 'attachment; filename="loge-fixture.json.gz"',
            "x-loge-backup-notes": encodeURIComponent(JSON.stringify({ outside: ["/srv/fixture.key"], skipped: [] })),
          },
          body: "fixture",
        })
      : route.fulfill({ status: 403, json: { error: "wrong password" } }),
  );
  await page.goto(`${url}/updates`);
  await page.getByLabel("Your Loge password").fill("fixture");
  await page.locator("#backup-download").click();
  await page.getByText("wrong password").waitFor();
  right = true;
  const file = page.waitForEvent("download");
  await page.locator("#backup-download").click();
  expect((await file).suggestedFilename()).toBe("loge-fixture.json.gz");
  await page.getByText(/\/srv\/fixture\.key is outside/).waitFor();
  expect(await page.locator("#backup-password").inputValue()).toBe("");
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await page.close();
});

it("finds a run again after its connection dropped", async () => {
  const { page, api, seen } = await open(1280);
  api["GET /api/run"] = { running: "apply", id: "run-1", last: null };
  // the stream ends without the final "done"
  await page.route("**/api/run/events", (route) => {
    seen.push("stream");
    return route.fulfill({ contentType: "text/event-stream", body: "event: log\ndata: working\n\n" });
  });
  await page.goto(`${url}/apply`);
  await page.getByText(/Reconnecting/).waitFor();
  expect(await page.locator("#run").count()).toBe(0);
  // still running: it follows the stream again
  await expect.poll(() => seen.filter((x) => x === "stream").length, { timeout: 8000 }).toBeGreaterThan(1);
  api["GET /api/run"] = { running: null, id: null, last: { ...last(), id: "run-1" } };
  await page.getByText("All green").waitFor();
  expect(await page.locator("#run").textContent()).toBe("Run again");
  await page.close();
});

/** A run page whose event stream always breaks off, attached to a running `kind` with `before` as the last result. */
async function dropped(path: string, kind: string, before: unknown, setupDone = true) {
  const opened = await open(390);
  const { page, api } = opened;
  const config = api["GET /api/config"] as Record<string, unknown>;
  api["GET /api/config"] = { ...config, setupDone, step: "/test" };
  api["GET /api/run"] = { running: kind, id: "run-1", last: before };
  await page.route("**/api/run/events", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: "event: log\ndata: working\n\n" }),
  );
  await page.goto(`${url}${path}`);
  await page.getByText(/Reconnecting/).waitFor();
  return opened;
}

it("does not take another run's success for the final test", async () => {
  const { page, api } = await dropped("/test", "test", null, false);
  // the test was cut off, and another tab's Apply ended well in the meantime
  api["GET /api/run"] = { running: null, id: null, last: { ...last(), id: "run-2" } };
  await page.getByText(/did not finish/).waitFor();
  expect(await page.locator("#next").count()).toBe(0);
  expect(await page.getByText("All green").count()).toBe(0);
  await page.close();
});

it("does not follow another run to its end as the final test", async () => {
  const { page, api } = await dropped("/test", "test", null, false);
  const done = { ...last(), id: "run-2" };
  await page.unroute("**/api/run/events");
  await page.route("**/api/run/events", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: `event: done\ndata: ${JSON.stringify(done)}\n\n` }),
  );
  api["GET /api/run"] = { running: "apply", id: "run-1", last: null };
  await page.getByText(/did not finish/).waitFor();
  expect(await page.locator("#next").count()).toBe(0);
  await page.close();
});

it("does not show the previous result for a run that a restart cut off", async () => {
  const { page, api } = await dropped("/apply", "apply", last());
  api["GET /api/run"] = { running: null, id: null, last: last() };
  await page.getByText(/did not finish/).waitFor();
  expect(await page.getByText("All green").count()).toBe(0);
  expect(await page.locator("#run").count()).toBe(1);
  await page.close();
});

it("does not take another Apply's success for this one", async () => {
  const { page, api } = await dropped("/apply", "apply", last());
  api["GET /api/run"] = { running: null, id: null, last: { ...last(), id: "run-2" } };
  await page.getByText(/did not finish/).waitFor();
  expect(await page.getByText("All green").count()).toBe(0);
  await page.close();
});

it("offers neither a start nor Finish before it knows the last run, and no Finish while one runs", async () => {
  const { page, api } = await open(1280);
  const config = api["GET /api/config"] as Record<string, unknown>;
  api["GET /api/config"] = { ...config, setupDone: false, step: "/test" };
  api["POST /api/test"] = { started: true, id: "run-1" };
  let answer = () => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let asked = 0;
  await page.route("**/api/run", async (route) => {
    asked += 1;
    await answered;
    await route.fulfill({ json: { running: null, id: null, last: { ...last(), kind: "test" } } });
  });
  // a stream that stays open: the run is still going
  await page.route("**/api/run/events", () => {});
  await page.goto(`${url}/test`);
  await expect.poll(() => asked).toBeGreaterThan(0);
  expect(await page.locator("#run, #next").count()).toBe(0);
  answer();
  await page.locator("#next").waitFor();
  await page.locator("#run").click();
  await page.getByText("Working…").waitFor();
  expect(await page.locator("#next").count()).toBe(0);
  await page.close();
});

/** The answers of a server without a session for this browser, until `signIn` was asked with the right password. */
async function signedOut(page: Page, api: Record<string, unknown>) {
  const none = { status: 401, json: { error: "login required" } };
  let out = true;
  const state = api["GET /api/state"] as Record<string, unknown>;
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/sign-in/username") {
      if (route.request().postDataJSON().password !== "fixture")
        return route.fulfill({ status: 401, json: { message: "Invalid username or password" } });
      out = false;
      return route.fulfill({ headers: { "x-loge-token": "new" }, json: { token: "x", user: { id: "1" } } });
    }
    if (!out) return route.fallback();
    return path === "/api/state" ? route.fulfill({ json: { ...state, user: null } }) : route.fulfill(none);
  });
}

it("asks for the login when the session ended during a run, and finds the run again", async () => {
  const { page, api } = await dropped("/apply", "apply", null);
  await signedOut(page, api);
  const dialog = page.getByRole("dialog", { name: "You are signed out" });
  await dialog.waitFor();
  api["GET /api/run"] = { running: null, id: null, last: { ...last(), id: "run-1" } };
  await dialog.getByLabel("Password").fill("fixture");
  await page.keyboard.press("Enter");
  await page.getByText("All green").waitFor();
  expect(page.url()).toMatch(/\/apply$/);
  expect(await dialog.count()).toBe(0);
  await page.close();
});

it("keeps what was typed when the session ends in the middle of a form", async () => {
  const { page, api, seen } = await open(390);
  await page.goto(`${url}/storage`);
  await page.locator("#media").fill("/srv/typed");
  await signedOut(page, api);
  await page.locator("#save").focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "You are signed out" });
  await dialog.waitFor();
  expect(await overflow(page)).toBe(0);
  // "Not now" leaves the page usable; the next thing the user asks for brings the question back
  await dialog.getByRole("button", { name: "Not now" }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByText("You were signed out before this went through.").waitFor();
  await page.locator("#save").click();
  // the user name is filled in already
  expect(await dialog.getByLabel("User name").inputValue()).toBe("admin");
  await dialog.getByLabel("Password").fill("wrong");
  await page.keyboard.press("Enter");
  await dialog.getByText("Invalid username or password").waitFor();
  await dialog.getByLabel("Password").fill("fixture");
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });
  expect(page.url()).toMatch(/\/storage$/);
  expect(await page.locator("#media").inputValue()).toBe("/srv/typed");
  expect(await page.evaluate("document.activeElement.id")).toBe("save");
  // the button tests the folder first: the same press goes through now
  expect(seen).not.toContain("POST /api/storage/test");
  await page.keyboard.press("Enter");
  await expect.poll(() => seen).toContain("POST /api/storage/test");
  await page.close();
});

it("leads back to the page one wanted after signing in, and never out of the panel", async () => {
  for (const [from, to] of [
    ["/storage", "/storage"],
    ["/login?next=https%3A%2F%2Fother.example%2Fstorage", "/services"],
    ["/login?next=%2F%2Fother.example%2Fstorage", "/services"],
    ["/login?next=%2Fstorage%2F..%2F%2Fother.example", "/services"],
    ["/login?next=javascript%3Aalert(1)", "/services"],
  ] as const) {
    const { page, api } = await open(1280);
    await signedOut(page, api);
    await page.goto(`${url}${from}`);
    await page.locator("#user").fill("admin");
    await page.locator("#password").fill("fixture");
    await page.keyboard.press("Enter");
    await page.waitForURL(`${url}${to}`);
    await page.close();
  }
});

it("names passed and failed checks, and shows the settings tab once the final test passes", async () => {
  const { page, api } = await dropped("/test", "test", null, false);
  const config = api["GET /api/config"] as Record<string, unknown>;
  api["GET /api/config"] = { ...config, setupDone: true };
  const checks = [
    { name: "one", ok: true, detail: "fine" },
    { name: "two", ok: false, detail: "broken" },
  ];
  api["GET /api/run"] = { running: null, id: null, last: { ...last(), id: "run-1", kind: "test", checks } };
  const items = page.locator("#group-checks li");
  await items.first().waitFor();
  expect(await items.allTextContents()).toEqual(["Passed: one: fine", "Failed: two: broken"]);
  const tab = page.locator(".tabs a.on");
  await tab.waitFor();
  const box = await tab.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  await page.close();
});

it("lets the apps find Loge at home, says how that goes, and can switch it off", async () => {
  for (const width of [320, 1280]) {
    const { page, api } = await open(width);
    const config = (api["GET /api/config"] as { config: { plugins: string[]; access?: object } }).config;
    await page.goto(`${url}/access`);
    await page.locator('input[name="mode"][value="lan"]').waitFor();
    expect(await page.locator("#findable").count()).toBe(0); // without the player there is nothing to find

    config.plugins = [...config.plugins, "player"];
    const says = (state: string, text: string, addresses: string[] = []) => {
      api["GET /api/access/discovery"] = { state, text, addresses };
      return page.reload();
    };
    const box = page.locator("#discovery");
    const line = page.locator("#discovery-state");
    await says("on", "Loge's apps find this server.", ["192.168.1.10"]);
    await line.filter({ hasText: "192.168.1.10" }).waitFor();
    expect(await box.isChecked()).toBe(true);
    expect(await page.locator("#findable .notice.ok").count()).toBe(1);
    await says("taken", "Another program on this host keeps the port.");
    await page.locator("#findable .notice.warn").waitFor();
    expect(await page.locator("#findable .notice.error").count()).toBe(0);
    await says("missing", "not running");
    await line.filter({ hasText: "next Apply" }).waitFor();
    // Docker Desktop: said as it is, not as something to repair
    await says("unsupported", "The search does not work on this computer: Docker Desktop …");
    await page.locator("#findable .notice.info").waitFor();
    expect(await box.count()).toBe(0);

    await says("on", "Loge's apps find this server.", ["192.168.1.10"]);
    await box.focus();
    await page.keyboard.press("Space");
    expect(await box.isChecked()).toBe(false);
    expect(await line.count()).toBe(0);
    expect(await overflow(page)).toBe(0);
    api["PUT /api/config"] = { ok: true };
    const saved = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/api/config"));
    await page.locator("#save").click();
    expect((await saved).postDataJSON().access).toMatchObject({ mode: "lan", discovery: false });
    await page.close();
  }
});

it("shows a code that brings a phone to this server, made in the browser and without a secret", async () => {
  const id = "9f2c".repeat(8);
  const home = { kind: "home", url: "http://192.168.1.10:8090" };
  const tailnet = { kind: "tailnet", url: "https://loge-test.tail1234.ts.net:7443" };
  const domain = { kind: "domain", url: "https://play.example.org" };
  for (const width of [320, 1280]) {
    const { page, api } = await open(width);
    const config = (api["GET /api/config"] as { config: { plugins: string[] } }).config;
    config.plugins = [...config.plugins, "player"];
    const outside: string[] = [];
    page.on("request", (r) => !r.url().startsWith(url) && outside.push(r.url()));
    const card = page.locator("#on-phone");
    const shown = () => pixels(card.locator("svg.qr"));

    await page.goto(`${url}/access`);
    await page.locator("#findable").waitFor();
    expect(await card.count()).toBe(0);
    api["GET /api/access/app"] = { serverId: id, addresses: [] };
    await page.reload();
    await card.filter({ hasText: "next Apply" }).waitFor();
    expect(await card.locator("svg").count()).toBe(0);

    api["GET /api/access/app"] = { serverId: id, addresses: [home, tailnet] };
    await page.reload();
    await card.locator("svg.qr").waitFor();
    expect(await shown()).toEqual(is(`${home.url}/#loge=1&id=${id}&at=${tailnet.url}`));
    expect(await card.textContent()).toContain(tailnet.url);
    expect(await page.locator("#short-name").textContent()).toMatch(/This one is called "loge-test"/);
    expect(await overflow(page)).toBe(0);

    // with a domain the camera gets that one: it works from everywhere
    api["GET /api/access/app"] = { serverId: id, addresses: [home, domain] };
    await page.reload();
    await card.filter({ hasText: domain.url }).waitFor();
    expect(await shown()).toEqual(is(`${domain.url}/#loge=1&id=${id}&at=${home.url}`));
    expect(await page.locator("#short-name").count()).toBe(0);
    await card.getByText("camera opens the player in the browser").waitFor();
    // a browser signs in over HTTPS only: the code stays right for the app, which has no cookie
    Object.assign(config, { access: { mode: "proxy" }, player: { cookies: "always" } });
    await page.reload();
    await card.getByText("It is for the app only").waitFor();
    expect(await card.locator("svg.qr").count()).toBe(1);
    expect(outside).toEqual([]);
    await page.close();
  }
});

it("explains a word by click, touch and keyboard, inside the screen, without ticking the option it is in", async () => {
  const { page } = await open(320);
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(`${url}/access`);
  const proxy = page.locator('input[name="mode"][value="proxy"]');
  const btn = page.getByRole("button", { name: "What is “Reverse proxy”?" });
  const pop = page.locator(".term-pop");
  await btn.click();
  await pop.waitFor();
  expect(await btn.getAttribute("aria-expanded")).toBe("true");
  expect(await pop.textContent()).toMatch(/^Reverse proxy.*Traefik/);
  expect(await proxy.isChecked()).toBe(false);
  const box = await pop.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 320).toBe(true);
  expect(await overflow(page)).toBe(0);
  // the note is read out
  expect(await page.getByRole("status").filter({ hasText: "Reverse proxy:" }).count()).toBe(1);
  // Escape closes it and leaves the focus on its button
  await page.keyboard.press("Escape");
  await pop.waitFor({ state: "detached" });
  expect(await page.evaluate<string>("document.activeElement?.getAttribute('aria-label') ?? ''")).toBe(
    "What is “Reverse proxy”?",
  );
  // Enter opens it again, pressing elsewhere closes it
  await page.keyboard.press("Enter");
  await pop.waitFor();
  await page.locator("h1").click();
  await pop.waitFor({ state: "detached" });
  // a finger: tap opens, a second tap closes
  await btn.dispatchEvent("click");
  await pop.waitFor();
  await btn.dispatchEvent("click");
  await pop.waitFor({ state: "detached" });
  expect(await proxy.isChecked()).toBe(false);
  expect(errors).toEqual([]);
  await page.close();
});

it("opens a word's note when the mouse rests on it, and closes it when the mouse leaves", async () => {
  const { page } = await open(1280);
  await page.goto(`${url}/access`);
  await page.getByRole("button", { name: "What is “Home network (LAN)”?" }).hover();
  await page.locator(".term-pop").waitFor();
  await page.locator("h1").hover();
  await page.locator(".term-pop").waitFor({ state: "detached" });
  await page.close();
});

it("says so when the scan for existing containers fails, and goes on once a scan finds nothing", async () => {
  const { page, api } = await open(390);
  const config = api["GET /api/config"] as { config: Record<string, unknown> };
  api["GET /api/config"] = { ...config, setupDone: false, step: "/adopt" };
  let failing = true;
  await page.route("**/api/adopt", (route) =>
    failing
      ? route.fulfill({ status: 500, json: { error: "connect EACCES /var/run/docker.sock" } })
      : route.fulfill({ json: api["GET /api/adopt"] }),
  );
  await page.goto(`${url}/adopt`);
  await page.locator("#scan-failed").waitFor();
  expect(await page.locator("#scan-failed").textContent()).toMatch(/could not look.*EACCES/);
  // a failed scan is no empty one: the step stays, and nothing moves on by itself
  expect(await page.locator('ol[aria-label="Setup steps"] li').allTextContents()).toContain("Existing stack");
  await page.locator("#without-scan").waitFor();
  expect(page.url()).toMatch(/\/adopt$/);
  failing = false;
  await page.locator("#look-again").click();
  await page.waitForURL("**/install");
  expect(await page.locator('ol[aria-label="Setup steps"] li').allTextContents()).not.toContain("Existing stack");
  await page.close();
});

it("starts one run for a double click, and follows a run another tab started", async () => {
  const { page, api, seen } = await open(1280);
  api["POST /api/apply"] = { started: true, id: "run-9" };
  // a stream that stays open: the run goes on
  await page.route("**/api/run/events", () => {});
  await page.goto(`${url}/apply`);
  await page.locator("#run").dblclick();
  await page.getByText("Working…").waitFor();
  expect(seen.filter((x) => x === "POST /api/apply").length).toBe(1);
  await page.close();

  const other = await open(1280);
  other.api["GET /api/run"] = { running: null, id: null, last: null };
  await other.page.route("**/api/run/events", () => {});
  await other.page.route("**/api/apply", (route) =>
    route.fulfill({ status: 409, json: { error: "a apply run is in progress" } }),
  );
  await other.page.goto(`${url}/apply`);
  await other.page.locator("#run").waitFor();
  other.api["GET /api/run"] = { running: "apply", id: "run-8", last: null };
  await other.page.locator("#run").click();
  await other.page.getByText("Working…").waitFor();
  expect(await other.page.getByText(/in progress/).count()).toBe(0);
  await other.page.close();
});

it("applies the sources on their own page in the wizard, on a phone, with every way on screen", async () => {
  const { page, api, seen } = await open(320);
  const config = api["GET /api/config"] as { config: Record<string, unknown> };
  api["GET /api/config"] = { ...config, setupDone: false, step: "/apply" };
  api["POST /api/apply/auto"] = { started: false, running: null, id: "run-0", last: last(1) };
  await page.goto(`${url}/apply`);
  await page.waitForURL("**/sources");
  await page.locator("#run-failed").waitFor();
  expect(await overflow(page)).toBe(0);
  for (const id of ["#back", "#run"]) {
    const box = await page.locator(id).boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 320, id).toBe(true);
  }
  expect(await page.locator("#run").textContent()).toBe("Try again");
  // the result for these settings: no second run
  expect(seen.filter((x) => x === "POST /api/apply").length).toBe(0);
  await page.locator("#back").click();
  await page.locator("#save").waitFor();
  await page.close();
});

it("says that torrents upload, wherever Loge would download without a debrid account", async () => {
  const { page } = await open(320);
  await page.goto(`${url}/sources`);
  await page.locator('input[name="hasdebrid"][value="no"]').check();
  await page
    .locator("#torrentupload")
    .getByText(/others can see your IP address/)
    .waitFor();
  expect(await overflow(page)).toBe(0);
  await page.locator('input[name="hasdebrid"][value="new"]').check();
  expect(await page.locator("#torrentupload").count()).toBe(0);
  await page.close();
});

it("does not wait for a source that the user's own Sonarr and Radarr bring", async () => {
  const { page, api } = await open(390);
  const config = api["GET /api/config"] as { config: Record<string, unknown> };
  const adopt = { sonarr: { container: "my-sonarr" }, radarr: { container: "my-radarr" } };
  api["GET /api/config"] = { ...config, config: { ...config.config, adopt }, setupDone: false, touched: [] };
  await page.goto(`${url}/sources`);
  await page.getByText(/your own Sonarr and Radarr keep theirs/).waitFor();
  expect(await page.locator("#save").isEnabled()).toBe(true);
  expect(await page.locator("#no-source, #nosource").count()).toBe(0);
  await page.close();
});

it("leads to a debrid account step by step, on a phone too", async () => {
  const { page, api, seen } = await open(320);
  const config = api["GET /api/config"] as { config: Record<string, unknown> };
  api["GET /api/config"] = {
    ...config,
    config: { mode: "streaming", content: ["movies"], plugins: ["core", "streaming"], sources: {}, adopt: {} },
    setupDone: false,
    step: "/sources",
  };
  api["GET /api/catalog/addons"] = {
    addons: [
      { id: "fixture", name: "Fixture stream", description: "", services: ["one"], types: ["debrid"], options: [] },
    ],
    debrid: [
      {
        id: "one",
        name: "Service one",
        signUpUrl: "https://one.example/",
        keyUrl: "https://one.example/key",
        tested: true,
      },
      { id: "two", name: "Service two", signUpUrl: null, keyUrl: null, tested: false },
    ],
  };
  api["POST /api/sources/debrid"] = { ok: true, detail: "Accepted" };
  await page.goto(`${url}/sources`);
  // what it costs is said before anything links to a sign-up
  await page.getByText(/costs a few euros a month/).waitFor();
  expect(await page.locator("#save").isDisabled()).toBe(true);
  await page.locator('input[name="hasdebrid"][value="new"]').check();
  await page.locator("#debrid").selectOption("one");
  await page.getByText(/free plan is not enough/).waitFor();
  expect(await overflow(page)).toBe(0);
  // a service without known pages: the steps stay, without buttons that lead nowhere
  await page.locator("#debrid").selectOption("two");
  expect(await page.locator("#debridsteps > li").count()).toBe(4);
  expect(await page.locator("#debridsteps a").count()).toBe(0);
  await page.locator("#debrid").selectOption("one");
  await page.locator("#debridkey").fill("fixture-key");
  // a key never goes to another service than the one it was typed for
  await page.locator("#debrid").selectOption("two");
  expect(await page.locator("#debridkey").inputValue()).toBe("");
  await page.locator("#debrid").selectOption("one");
  await page.locator("#debridkey").fill("fixture-key");
  // but it and the service survive a change of mind about the first answer
  await page.locator('input[name="hasdebrid"][value="yes"]').check();
  expect(await page.locator("#debridkey").inputValue()).toBe("fixture-key");
  await page.locator('input[name="hasdebrid"][value="new"]').check();
  await page.locator("#save").click();
  await page.locator("#keyverdict").getByText("Accepted").waitFor();
  expect(seen.filter((x) => x === "PUT /api/config").length).toBe(0);
  // nothing is picked for the user, who picks or goes on without
  expect(await page.locator("#addons input:checked").count()).toBe(0);
  expect(await page.locator("#save").isDisabled()).toBe(true);
  expect(await page.locator("#nosource").isEnabled()).toBe(true);
  expect(await overflow(page)).toBe(0);
  await page.locator("#addons input").first().check();
  expect(await page.locator("#nosource").count()).toBe(0);
  await page.locator("#save").click();
  await expect.poll(() => seen.filter((x) => x === "PUT /api/config").length).toBe(1);
  await page.close();
});

it("keeps the saved sources and key, and takes spaces for no key", async () => {
  const { page, api } = await open(1280);
  const config = api["GET /api/config"] as { config: Record<string, unknown> };
  const sources = { debrid: { provider: "one" }, indexers: [], streamAddons: ["second"] };
  const plugins = ["core", "streaming"];
  api["GET /api/config"] = {
    ...config,
    config: { mode: "streaming", content: ["movies"], plugins, sources, adopt: {} },
    secrets: { debrid: true },
  };
  const addon = { description: "", services: ["one"], types: ["debrid"], options: [] };
  api["GET /api/catalog/addons"] = {
    addons: [
      { id: "first", name: "First", ...addon },
      { id: "second", name: "Second", ...addon },
    ],
    debrid: [{ id: "one", name: "Service one", signUpUrl: null, keyUrl: null, tested: true }],
  };
  api["POST /api/sources/debrid"] = { ok: true, detail: "Accepted" };
  await page.goto(`${url}/sources`);
  await page.locator("#keyverdict").getByText("Accepted").waitFor();
  await expect.poll(() => page.locator("#addons input:checked").count()).toBe(1);
  await page.locator("#debridkey").fill("   ");
  const saved = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/api/config"));
  await page.locator("#save").click();
  const body = (await saved).postDataJSON();
  expect(body.sources).toEqual(sources);
  expect(body.secrets).toBeUndefined();
  await page.close();
});

const found = (name: string) => ({
  name,
  kind: "jellyfin",
  title: "Jellyfin",
  image: "jellyfin/jellyfin:10",
  state: "running",
  networks: ["bridge"],
  ports: [],
  mounts: [],
  adoptable: true,
  key: { ok: true, detail: "readable" },
  route: { onLoge: false, canConnect: true, hostPort: 8096, port: 8096 },
});

it("does not open a later step when Existing stack drops out of the steps", async () => {
  const { page, api } = await open(1280);
  const config = api["GET /api/config"] as { config: Record<string, unknown> };
  api["GET /api/config"] = { ...config, setupDone: false, step: "/install" };
  let answer = () => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route("**/api/adopt", async (route) => {
    await answered;
    await route.fulfill({ json: api["GET /api/adopt"] });
  });
  await page.goto(`${url}/install`);
  await page.locator('ol[aria-label="Setup steps"] li', { hasText: "Existing stack" }).waitFor();
  answer();
  await page.locator('ol[aria-label="Setup steps"] li', { hasText: "Existing stack" }).waitFor({ state: "detached" });
  // Install is where the user is; Sources is still ahead
  expect(await page.locator('ol[aria-label="Setup steps"] li', { hasText: "Sources" }).locator("a").count()).toBe(0);
  expect(await page.locator('ol[aria-label="Setup steps"] li', { hasText: "Language" }).locator("a").count()).toBe(1);
  await page.close();
});

it("keeps Loge's own services when the user chose them over containers it found", async () => {
  const { page, api } = await open(1280);
  const config = api["GET /api/config"] as { config: Record<string, unknown> };
  api["GET /api/config"] = { ...config, setupDone: false, step: "/adopt" };
  const report = {
    found: [found("my-jellyfin")],
    configured: {},
    suggested: { jellyfin: { container: "my-jellyfin", connect: true } },
    add: [],
    changes: [],
    problems: [],
  };
  api["GET /api/adopt"] = report;
  api["POST /api/adopt/check"] = report;
  await page.goto(`${url}/adopt`);
  // "adopt" is among the sections the user saved: an empty choice is a choice
  expect(await page.locator("#adopt-jellyfin").inputValue()).toBe("");
  const untouched = api["GET /api/config"] as { touched: string[] };
  api["GET /api/config"] = { ...untouched, touched: untouched.touched.filter((x) => x !== "adopt") };
  await page.reload();
  await expect.poll(() => page.locator("#adopt-jellyfin").inputValue()).toBe("my-jellyfin");
  await page.close();
});

it("goes to Install first when stream only switches to downloads in the wizard", async () => {
  const { page, api } = await open(390);
  const config = api["GET /api/config"] as { config: Record<string, unknown> };
  api["GET /api/config"] = {
    ...config,
    config: { mode: "streaming", content: ["movies"], plugins: ["core", "streaming"], sources: {}, adopt: {} },
    setupDone: false,
    step: "/sources",
  };
  api["GET /api/catalog/addons"] = { addons: [], debrid: [{ id: "fixture", name: "Fixture provider" }] };
  await page.goto(`${url}/sources`);
  page.once("dialog", (d) => void d.accept());
  await page.locator('input[name="hasdebrid"][value="no"]').check();
  await page.locator("#downloadsonly").click();
  await page.waitForURL("**/install");
  await page.close();
});

it("tells how to watch on a TV, with the server's LAN address instead of the browser's 127.0.0.1", async () => {
  const { page, api } = await open(390);
  const config = api["GET /api/config"] as { config: Record<string, unknown> };
  api["GET /api/config"] = {
    ...config,
    config: { ...config.config, storage: { media: "/srv/media", downloads: "/srv/media/downloads" } },
  };
  api["GET /api/services"] = [service("jellyfin", { plugin: "core" })];
  api["GET /api/access/front"] = { taken: [], proxy: null, lan: "192.168.1.20" };
  await page.goto(`${url}/services`);
  await page.locator("#watch-on-tv").waitFor();
  expect(await page.locator("#tv-address").textContent()).toBe("http://192.168.1.20:8096");
  expect(await page.locator("#watch-on-tv").textContent()).toMatch(/Jellyfin app.*app store/s);
  expect(await page.locator("#watch-on-tv").textContent()).toMatch(/Sign in as admin/);
  // the login for apps is an administrator's: said where it is shown
  expect(await page.locator("#apps-login-admin").textContent()).toMatch(/administrator/);
  expect(await overflow(page)).toBe(0);

  // the address is not known: never 127.0.0.1, and a sentence on where to find it
  api["GET /api/access/front"] = { taken: [], proxy: null, lan: null };
  await page.reload();
  await page.locator("#tv-address-unknown").waitFor();
  expect(await page.locator("#tv-address").textContent()).not.toMatch(/127\.0\.0\.1|localhost/);

  // with the user's own Jellyfin: their own login, not Loge's
  api["GET /api/config"] = {
    ...config,
    config: {
      ...config.config,
      storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
      adopt: { jellyfin: { container: "mine", connect: true } },
    },
  };
  // (a container of Loge's own that is still around is not the one to point at)
  api["GET /api/services"] = [
    service("jellyfin", { plugin: "core", wanted: false, state: "exited" }),
    service("jellyfin", { plugin: "adopted", adopted: true, port: 18096 }),
  ];
  await page.reload();
  await page.locator("#watch-on-tv").waitFor();
  expect(await page.locator("#watch-on-tv").textContent()).toMatch(/a user of your own Jellyfin/);
  expect(await page.locator("#tv-address").textContent()).toMatch(/:18096$/);
  // Loge found no port their Jellyfin is published on: no made-up 8096
  api["GET /api/services"] = [service("jellyfin", { plugin: "adopted", adopted: true, port: null })];
  await page.reload();
  await page.locator("#tv-address-own").waitFor();
  expect(await page.locator("#watch-on-tv").textContent()).not.toMatch(/8096/);
  expect(await page.locator("#tv-address-unknown").count()).toBe(0);

  // audiobooks only: nothing for a TV
  api["GET /api/config"] = {
    ...config,
    config: { ...config.config, content: [], storage: { media: "/srv/media", downloads: "/srv/media/downloads" } },
  };
  await page.reload();
  await page.locator("#apps-login-admin").waitFor();
  expect(await page.locator("#watch-on-tv").count()).toBe(0);
  await page.close();
});

it("shows how to watch once the final test passed, and not before", async () => {
  const { page, api } = await open(1280);
  const config = api["GET /api/config"] as { config: Record<string, unknown> };
  api["GET /api/config"] = {
    ...config,
    config: { ...config.config, storage: { media: "/srv/media", downloads: "/srv/media/downloads" } },
  };
  api["GET /api/services"] = [service("jellyfin", { plugin: "core" })];
  api["GET /api/run"] = { running: null, id: null, last: { ...last(1), kind: "test" } };
  await page.goto(`${url}/test`);
  await page.locator("#run").waitFor();
  expect(await page.locator("#watch-on-tv").count()).toBe(0);
  api["GET /api/run"] = { running: null, id: null, last: { ...last(), kind: "test" } };
  await page.reload();
  await page.locator("#watch-on-tv").waitFor();
  await page.close();
});

it("starts Services with the way to watch, where the wizard ends: Loge's player, or Jellyfin without it", async () => {
  for (const width of [320, 1280]) {
    const { page, api, seen } = await open(width);
    const answer = api["GET /api/config"] as { config: Record<string, unknown> };
    const config: Record<string, unknown> = {
      ...answer.config,
      storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
    };
    const set = (more: object = {}) => {
      api["GET /api/config"] = { ...answer, config, ...more };
    };
    set({ setupDone: false, step: "/test" });
    api["POST /api/finish"] = { ok: true };
    api["GET /api/access/front"] = { taken: [], proxy: null, lan: "192.168.1.20" };
    const jellyfin = service("jellyfin", { plugin: "core", open: "/api/open/jellyfin" });
    api["GET /api/services"] = [jellyfin];
    api["GET /api/run"] = { running: null, id: null, last: { ...last(), kind: "test" } };
    await page.goto(`${url}/test`);
    await page.locator("#next").waitFor();
    set();
    await page.locator("#next").click();
    await page.waitForURL("**/services");
    expect(seen).toContain("POST /api/finish");
    const card = page.locator("#watch");
    await card.waitFor();
    // the first thing on the page, and in view
    expect(await page.locator("main > .card").first().getAttribute("id")).toBe("watch");
    const now = page.locator("#watch-now");
    await expect.poll(async () => ((await now.boundingBox())?.y ?? -1) > 0).toBe(true);
    expect(((await now.boundingBox())?.y ?? 9999) < 700).toBe(true);
    expect(await now.getAttribute("href")).toBe("/api/open/jellyfin");
    expect(await card.locator(".address").allTextContents()).toEqual(["http://192.168.1.20:8096"]);
    expect(await card.textContent()).toMatch(/are in Jellyfin/);
    expect(await overflow(page)).toBe(0);

    // the player switched on, and set up by an Apply
    config.plugins = ["core", "downloads", "player"];
    config.access = { mode: "domain", domain: "example.org", hosts: { jellyfin: "watch", player: "play" } };
    config.profiles = [{ id: "miamiamia", name: "Mia", newTitles: "ask" }];
    set();
    api["GET /api/services"] = [
      jellyfin,
      service("player", { plugin: "player", port: 8090, open: "/api/open/player" }),
    ];
    api["GET /api/access/app"] = {
      serverId: "9f2c".repeat(8),
      addresses: [
        { kind: "home", url: "http://192.168.1.20:8090" },
        { kind: "domain", url: "https://play.example.org" },
      ],
    };
    await page.reload();
    await card.getByText("are in Loge's player").waitFor();
    expect(await now.getAttribute("href")).toBe("/api/open/player?path=/login");
    expect(await card.locator(".address").allTextContents()).toEqual([
      "http://192.168.1.20:8090",
      "https://play.example.org",
    ]);
    await card.getByText("shows how each person gets in").waitFor();
    expect(await overflow(page)).toBe(0);

    // the player's own row signs in as Loge's user, without asking who is watching; else it leads the same way: past a
    // sign-in Loge has no user for, and nowhere when only a proxy knows
    const row = page.locator("#svc-player").getByRole("link", { name: "Open" });
    expect(await row.getAttribute("href")).toBe("/api/open/player");
    config.access = { mode: "proxy" };
    config.adopt = { jellyfin: { container: "mine" } };
    set();
    const player = service("player", { plugin: "player", port: 8090, open: "/api/open/player", link: { hint: "" } });
    api["GET /api/services"] = [service("jellyfin", { adopted: true, open: null }), player];
    await page.reload();
    await card.getByText("Sign in there with a user of your own Jellyfin").waitFor();
    for (const link of [now, row]) expect(await link.getAttribute("href")).toBe("http://192.168.1.20:8090");
    config.player = { cookies: "always" };
    set();
    (api["GET /api/access/app"] as { addresses: unknown[] }).addresses.pop();
    await page.reload();
    await card.getByText("The player's address at your reverse proxy").waitFor();
    for (const link of [now, row]) expect(await link.count()).toBe(0);
    expect(await overflow(page)).toBe(0);
    delete config.player;
    delete config.adopt;
    set();

    // nothing to open while it does not run
    api["GET /api/services"] = [service("jellyfin", { state: "exited" })];
    await page.reload();
    await card.getByText("not running right now").waitFor();
    expect(await now.count()).toBe(0);
    await page.close();
  }
});

it("lets the wizard finish when only streaming fails, and not when anything else does", async () => {
  const { page, api, seen } = await open(390);
  const config = api["GET /api/config"] as Record<string, unknown>;
  api["GET /api/config"] = { ...config, setupDone: false, step: "/test" };
  api["POST /api/finish"] = { ok: true };
  const stream = { name: "probe title plays", ok: false, detail: "Fixture Film: no streams", optional: true };
  const result = (failed: number, checks: unknown[]) => ({
    running: null,
    id: null,
    last: { ...last(), kind: "test", failed, checks },
  });
  // a required check failed as well
  api["GET /api/run"] = result(2, [stream, { name: "services healthy", ok: false, detail: "8 services" }]);
  await page.goto(`${url}/test`);
  await page.locator("#run").waitFor();
  expect(await page.locator("#without, #next").count()).toBe(0);
  // a step of the run failed as well: the checks alone do not show it
  api["GET /api/run"] = result(2, [stream]);
  await page.reload();
  await page.locator("#run").waitFor();
  expect(await page.locator("#without, #next").count()).toBe(0);

  api["GET /api/run"] = result(1, [{ name: "services healthy", ok: true, detail: "9 services" }, stream]);
  await page.reload();
  await page.locator("#without-note").waitFor();
  expect(await page.locator("#next").count()).toBe(0);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await page.locator("#without").click();
  await page.waitForURL("**/services");
  expect(seen).toContain("POST /api/finish");
  await page.close();
});

it("does not take the country from another language of the browser", async () => {
  const { page, api } = await open(390);
  const config = api["GET /api/config"] as Record<string, unknown>;
  api["GET /api/config"] = { ...config, setupDone: false, step: "/language", touched: [] };
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "language", { get: () => "de" });
    Object.defineProperty(navigator, "languages", { get: () => ["de", "en-US"] });
  });
  await page.goto(`${url}/language`);
  await expect.poll(() => page.getByLabel(/country/i).inputValue()).toBe("DE");
  await page.close();
});

it("goes on without hardware transcoding when the detection fails", async () => {
  const { page, api } = await open(390);
  const config = api["GET /api/config"] as Record<string, unknown>;
  api["GET /api/config"] = { ...config, setupDone: false, step: "/hardware" };
  await page.route("**/api/hardware", (route) => route.fulfill({ status: 500, json: { error: "fixture failure" } }));
  let saved: { hardware?: unknown } = {};
  await page.route("**/api/config", (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    saved = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(`${url}/hardware`);
  await page.locator("#hw-failed").waitFor({ timeout: 20_000 });
  await page.locator("#save").click();
  await expect.poll(() => saved.hardware).toEqual({ transcode: "none" });
  await page.close();
});

it("names a run's steps in words", async () => {
  const { page, api } = await open(1280);
  api["GET /api/run"] = {
    running: null,
    id: null,
    last: {
      ...last(1),
      results: [
        { service: "radarr", step: "health", status: "failed", detail: "timeout waiting for radarr health (refused)" },
        { service: "jellyfin", step: "container", status: "done", detail: "created" },
      ],
    },
  };
  await page.goto(`${url}/apply`);
  const rows = page.locator(".steps-done tr");
  // the groups without a failure are folded: their rows are on the page, not on screen
  await rows.first().waitFor({ state: "attached" });
  const text = (await rows.allTextContents()).join("\n");
  expect(text).toMatch(/Film downloads \(Radarr\)\s*starts and answers\s*failed\s*did not answer in time \(refused\)/);
  expect(text).toMatch(/Media server \(Jellyfin\)\s*container\s*changed\s*created/);
  expect(text).not.toMatch(/health/);
  await page.close();
});

it("points to a reverse proxy that already runs here, and says when ports 80 and 443 are taken", async () => {
  const { page, api } = await open(390);
  api["GET /api/access/front"] = {
    taken: [
      { port: 80, container: "edge" },
      { port: 443, container: "edge" },
    ],
    proxy: { container: "edge", title: "Traefik" },
    lan: "192.168.1.20",
  };
  await page.goto(`${url}/access`);
  await page.locator("#proxy-found").waitFor();
  expect(await page.locator("#proxy-found").textContent()).toMatch(/Traefik already runs on this host/);
  // at home: the address a TV can use, not the browser's own
  expect(await page.locator(".pairs").first().textContent()).toMatch(/http:\/\/192\.168\.1\.20:8096/);
  expect(await page.locator("#ports-taken").count()).toBe(0);
  await page.locator('input[name="mode"][value="domain"]').check();
  expect(await page.locator("#ports-taken").textContent()).toMatch(
    /Ports 80 and 443 are already taken on this host, by the container edge/,
  );
  expect(await overflow(page)).toBe(0);
  await page.locator("#use-proxy").click();
  expect(await page.locator('input[name="mode"][value="proxy"]').isChecked()).toBe(true);
  expect(await page.locator("#proxy-found").count()).toBe(0);
  // the example for the proxy that was found
  expect(await page.locator("pre.cmd").textContent()).toContain(`url: "http://192.168.1.20:8096"`);
  await page.close();
});

it("lists every published site with its real port, and saves the host names", async () => {
  const { page, api } = await open(390);
  const cfg = api["GET /api/config"] as { config: object };
  const hosts = { jellyfin: "watch", seerr: "wishes", panel: "loge", audiobooks: "books", player: "play" };
  cfg.config = { ...cfg.config, access: { mode: "proxy", hosts } };
  api["GET /api/access/front"] = { taken: [], proxy: null, lan: "192.168.1.20" };
  api["GET /api/access/targets"] = [
    { key: "jellyfin", title: "Jellyfin", port: null, host: "watch" },
    { key: "audiobooks", title: "Audiobookshelf", port: 13378, host: "books" },
    { key: "panel", title: "Loge panel", port: 9000, host: "loge" },
  ];
  await page.goto(`${url}/access`);
  const table = page.locator(".pairs").first();
  await table.getByText("http://192.168.1.20:13378").waitFor();
  expect(await table.textContent()).toContain("http://192.168.1.20:9000");
  expect(await table.textContent()).toMatch(/Jellyfin\s*port not known/);
  expect(await page.locator("#port-unknown").count()).toBe(1);
  const text = page.locator("pre.cmd");
  expect(await text.textContent()).toContain("proxy_pass http://192.168.1.20:13378;");
  await page.locator("#proxy-kind").selectOption("traefik");
  expect(await text.textContent()).toContain('url: "http://192.168.1.20:9000"');
  expect(await overflow(page)).toBe(0);
  // no clipboard on plain http: the text is selected instead
  await page.evaluate("Object.defineProperty(navigator, 'clipboard', { value: undefined })");
  await page.locator("#proxy-example-copy").click();
  expect(await page.evaluate("getSelection().toString()")).toContain("loge-audiobooks:");
  await page.locator("#proxy-kind").selectOption("caddy");
  const example = await text.textContent();
  expect(example).toContain("books.example.com {\n  reverse_proxy 192.168.1.20:13378");
  expect(example).toContain("reverse_proxy 192.168.1.20:<port>");
  expect(await overflow(page)).toBe(0);
  await page.locator('input[name="mode"][value="domain"]').check();
  await page.getByLabel("Host name for Audiobookshelf").fill("listen");
  expect(await overflow(page)).toBe(0);
  await page.locator('input[name="mode"][value="lan"]').check();
  const saved = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/api/config"));
  await page.locator("#save").click();
  // the name of a site that is not on the page (Requests is off) stays as it was
  expect((await saved).postDataJSON().access.hosts).toEqual({ ...hosts, audiobooks: "listen" });
  await page.close();
});

it("tells the player about the user's own proxy, and keeps its other settings (#57)", async () => {
  for (const width of [320, 1280]) {
    const { page, api } = await open(width);
    const cfg = api["GET /api/config"] as { config: { plugins: string[] } & Record<string, unknown> };
    cfg.config = {
      ...cfg.config,
      plugins: [...cfg.config.plugins, "player"],
      access: { mode: "proxy", hosts: {} },
      player: { newRequesters: "admin", downloadsGb: 7 },
    };
    api["GET /api/access/front"] = { taken: [], proxy: null, lan: "192.168.1.20", gateway: null };
    await page.goto(`${url}/access`);
    const box = page.locator("#trusted-proxies");
    await page.locator("#proxy-untrusted").waitFor();
    expect(await box.inputValue()).toBe("");
    // before the first Apply Loge does not know the address of its own network
    await page.getByText("come back here after the first Apply").waitFor();
    expect(await page.locator("#proxy-here").count()).toBe(0);

    api["GET /api/access/front"] = { taken: [], proxy: null, lan: "192.168.1.20", gateway: "172.18.0.1" };
    await page.reload();
    await page.locator("#proxy-here").click();
    expect(await box.inputValue()).toBe("172.18.0.1, 192.168.1.20");
    expect(await page.locator("#proxy-untrusted").count()).toBe(0);
    expect(await page.locator("#proxy-here").count()).toBe(0);
    expect(await page.locator("#proxy-wide").count()).toBe(0);
    await box.fill("192.168.20.0/24");
    await page.locator("#proxy-wide").filter({ hasText: "192.168.20.0/24" }).waitFor();
    await box.fill("192.168.20.10 172.18.0.1");
    await page.getByText("My proxy does not say").click();
    await page.locator("#cookies-always").check();
    expect(await overflow(page)).toBe(0);
    const put = () => page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/api/config"));
    let saved = put();
    await page.locator("#save").click();
    expect((await saved).postDataJSON().player).toEqual({
      newRequesters: "admin",
      downloadsGb: 7,
      trustedProxies: ["192.168.20.10", "172.18.0.1"],
      cookies: "always",
    });
    // another way in: the settings stay as they are, and count for nothing there
    await page.locator('input[name="mode"][value="lan"]').check();
    expect(await page.locator("#player-proxy").count()).toBe(0);
    saved = put();
    await page.locator("#save").click();
    expect((await saved).postDataJSON().player).toBeUndefined();
    // what the server refuses is said, and what was typed stays
    await page.locator('input[name="mode"][value="proxy"]').check();
    await box.fill("0.0.0.0/0");
    await page.route("**/api/config", (r) =>
      r.request().method() === "PUT" ? r.fulfill({ status: 400, json: { error: "too wide" } }) : r.fallback(),
    );
    await page.locator("#save").click();
    await page.locator(".notice.error").filter({ hasText: "too wide" }).waitFor();
    expect(await box.inputValue()).toBe("0.0.0.0/0");
    await page.close();
  }
});

it("says why there is no list of addresses", async () => {
  const { page, api } = await open(390);
  delete api["GET /api/access/targets"];
  await page.goto(`${url}/access`);
  await page.getByText("The list of addresses: no fixture").waitFor();
  await page.close();
});

it("says where films belong, and names one that lies elsewhere", async () => {
  const { page, api } = await open(390);
  const loose =
    "Loge looks for films in /srv/media/Movies and series in /srv/media/TV only, and there are videos elsewhere.";
  api["POST /api/storage/test"] = { ok: true, lines: [], hardlinks: true, warning: null, loose, owner: null };
  await page.goto(`${url}/storage`);
  await page.getByText("Films you already have belong in Movies/ below it, series in TV/.").waitFor();
  await page.locator("#save").click();
  await page.locator("#loose-films").getByText(loose).waitFor();
  expect(await overflow(page)).toBe(0);
  // it is a hint: the way on is open
  expect(await page.locator("#save").textContent()).not.toBe("Test");
  await page.close();
});

it("says when a folder with files belongs to someone else, and offers to run as its owner", async () => {
  const { page, api } = await open(390);
  const note = "/srv/media/Movies already has files and belongs to 1026:100. Loge leaves its owner as it is.";
  api["POST /api/storage/test"] = {
    ok: true,
    lines: [{ ok: true, text: "folders /srv/media/Movies" }],
    hardlinks: true,
    warning: null,
    owner: { text: note, uidgid: "1026:100" },
  };
  await page.goto(`${url}/storage`);
  await page.locator("#save").click();
  await page.locator("#foreign-owner").waitFor();
  expect(await page.locator("#foreign-owner").textContent()).toBe(note);
  expect(await overflow(page)).toBe(0);
  await page.locator("#use-owner").click();
  expect(await page.locator("#uid").inputValue()).toBe("1026");
  expect(await page.locator("#gid").inputValue()).toBe("100");
  // other values than the tested ones: test again before going on, and the offer is taken
  expect(await page.locator("#save").textContent()).toBe("Test");
  expect(await page.locator("#use-owner").count()).toBe(0);

  // an owner Loge would not run as (root, several, unreadable): the note, without the offer
  api["POST /api/storage/test"] = { ...(api["POST /api/storage/test"] as object), owner: { text: note, uidgid: null } };
  await page.locator("#uid").fill("1000", { force: true });
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/storage/test")),
    page.locator("#save").click(),
  ]);
  await page.getByRole("button", { name: "Testing…" }).waitFor({ state: "detached" });
  await page.locator("#foreign-owner").waitFor();
  expect(await page.locator("#use-owner").count()).toBe(0);
  // another folder: what the test said about the old one is gone
  await page.locator("#media").fill("/srv/other");
  expect(await page.locator("#foreign-owner").count()).toBe(0);
  await page.close();
});

it("suggests a media folder that fits this host, and keeps what the user chose", async () => {
  const { page, api } = await open(390);
  const fresh = { ...(api["GET /api/config"] as { config: object }), setupDone: false };
  api["GET /api/config"] = { ...fresh, config: { ...fresh.config, storage: undefined } };
  const media = page.locator("#media");
  const downloads = page.locator("#downloads");

  // a Synology with a shared folder for media: that one, run as its owner
  api["GET /api/storage/suggest"] = { media: "/volume1/Media", owner: { uid: 1026, gid: 100 }, root: "/volume1" };
  await page.goto(`${url}/storage`);
  await expect.poll(() => media.inputValue()).toBe("/volume1/Media");
  expect(await downloads.inputValue()).toBe("/volume1/Media/downloads");
  expect(await page.locator("#uid").inputValue()).toBe("1026");
  // on a share a path of this host means nothing; back here the user's own folder is still there
  await media.fill("/volume1/Films");
  expect(await downloads.inputValue()).toBe("/volume1/Films/downloads");
  expect(await page.locator("#uid").inputValue()).toBe("1026");
  await page.locator('input[name="kind"][value="smb"]').check();
  await page.locator('input[name="kind"][value="local"]').check();
  expect(await media.inputValue()).toBe("/volume1/Films");

  // none that fits: no path that would only fail, and Browse starts where the shared folders are
  api["GET /api/storage/suggest"] = { media: null, root: "/volume1" };
  await page.goto(`${url}/storage`);
  await page.locator("#choose-folder").waitFor();
  expect(await media.inputValue()).toBe("");
  expect(await downloads.inputValue()).toBe("");
  expect(await page.locator("#save").isDisabled()).toBe(true);
  expect(await overflow(page)).toBe(0);
  await page.locator("#browse").click();
  expect(await page.locator("#picker-path").inputValue()).toBe("/volume1/");
  await page.getByRole("button", { name: "Cancel" }).click();

  // an answer that comes after the user typed changes nothing
  let answer = () => {};
  const typed = new Promise<void>((r) => {
    answer = r;
  });
  await page.route("**/api/storage/suggest", async (route) => {
    await typed;
    await route.fulfill({ json: { media: "/srv/media", root: null } });
  });
  await page.goto(`${url}/storage`);
  await media.fill("/data/films");
  const late = page.waitForResponse("**/api/storage/suggest");
  answer();
  await late;
  expect(await media.inputValue()).toBe("/data/films");
  expect(await downloads.inputValue()).toBe("/data/films/downloads");
  await page.close();
});

it("shows a pasted Jellyfin key as saved, and a port one of Loge's services needs as taken", async () => {
  const { page, api, seen } = await open(1280);
  const clash =
    "Port 5055 on this host is taken by the container wiki. Loge's own Seerr needs that port, so Install would fail for it.";
  const report = {
    found: [{ ...found("my-jellyfin"), key: { ok: false, detail: "saved in Loge (you pasted it)", saved: true } }],
    configured: { jellyfin: { container: "my-jellyfin", connect: true } },
    suggested: {},
    adopt: { jellyfin: { container: "my-jellyfin", connect: true } },
    add: [],
    changes: [],
    problems: [clash],
    clashes: [{ port: 5055, container: "wiki", service: "seerr" }],
  };
  api["GET /api/adopt"] = report;
  api["POST /api/adopt/check"] = report;
  await page.goto(`${url}/adopt`);
  await page.locator("#jellyfin-key-saved").waitFor();
  expect(await page.locator("#jellyfin-key-saved").textContent()).toMatch(/^Saved\./);
  await page.getByText(clash).waitFor();

  // "Look again" asks about the choice on screen too, not only about what is saved
  const before = seen.filter((k) => k === "POST /api/adopt/check").length;
  await page.getByRole("button", { name: "Look again" }).first().click();
  await expect.poll(() => seen.filter((k) => k === "POST /api/adopt/check").length).toBeGreaterThan(before);
  // a key typed and saved leaves the field: it is stored
  await page.locator("#jellyfin-key").fill("fixture-key");
  await page.locator("#save").click();
  await expect.poll(() => page.locator("#jellyfin-key").inputValue()).toBe("");
  await page.close();
});

it("starts with a profile for the owner, and says where profiles open without signing in", async () => {
  const api = answers();
  const { config } = api["GET /api/config"] as { config: Record<string, unknown> };
  config.player = { newRequesters: "admin", openProfiles: "tailnet" };
  config.access = { mode: "lan" };
  const { page } = await open(390, api);
  let sent: unknown;
  page.on("request", (r) => {
    if (r.method() === "PUT") sent = r.postDataJSON();
  });
  await page.goto(`${url}/profiles`);
  // the history of the administrator does not move along: said before the profile is made
  await page.locator("#start-with-you").getByText("your own profile starts with an empty history").waitFor();
  expect(await page.locator("#addresses-hidden").count()).toBe(0);
  const choice = page.getByRole("radiogroup", { name: "Open profiles without signing in" });
  // without Loge's own way into the tailnet it means "at home", and there is nothing to choose
  await expect.poll(() => choice.getByRole("radio", { name: /^At home/ }).isChecked()).toBe(true);
  expect(await choice.getByRole("radio").count()).toBe(2);
  await page.getByLabel("Name of a new person").fill("Dora");
  await page.getByRole("button", { name: "Add me" }).click();
  await page.locator("#save").click();
  await page.locator("#to-apply").waitFor();
  expect(sent).toMatchObject({ profiles: [{ name: "Dora", newTitles: "auto" }] });
  expect(sent).not.toHaveProperty("player");

  config.access = { mode: "tailscale" };
  config.player = { newRequesters: "admin" };
  await page.goto(`${url}/profiles`);
  const tailnet = choice.getByRole("radio", { name: /Tailscale/ });
  await tailnet.check();
  await choice.getByText("also people you shared this machine with").waitFor();
  expect(await overflow(page)).toBe(0);
  await page.locator("#save").click();
  await page.locator("#to-apply").waitFor();
  expect(sent).toMatchObject({ player: { newRequesters: "admin", openProfiles: "tailnet" } });
  await page.close();
});

it("asks what the first request of someone new leads to, and leaves the player's other settings alone", async () => {
  const api = answers();
  const { config } = api["GET /api/config"] as { config: Record<string, unknown> };
  // "tailnet" without Loge's own way into it shows as "at home": saving something else must not write that down
  config.player = { newRequesters: "import", openProfiles: "tailnet", trustedProxies: ["192.168.20.10"] };
  config.access = { mode: "lan" };
  const { page } = await open(390, api);
  let sent: unknown;
  page.on("request", (r) => {
    if (r.method() === "PUT") sent = r.postDataJSON();
  });
  const choice = page.getByRole("radiogroup", { name: "When someone new asks for a title" });
  // without requests there is nobody to ask
  config.plugins = ["core", "downloads", "player"];
  await page.goto(`${url}/profiles`);
  await page.getByRole("radiogroup", { name: "Open profiles without signing in" }).waitFor();
  expect(await choice.count()).toBe(0);

  config.plugins = ["core", "downloads", "requests", "player"];
  await page.goto(`${url}/profiles`);
  await expect.poll(() => choice.getByRole("radio", { name: /^They can ask/ }).isChecked()).toBe(true);
  await page.getByText("a Jellyfin account that is not in the list above").waitFor();
  await choice.getByText("is downloaded at once, without you seeing it first").waitFor();
  await choice.getByRole("radio", { name: /^Approve everything/ }).check();
  expect(await overflow(page)).toBe(0);
  await page.locator("#save").click();
  await page.locator("#to-apply").waitFor();
  expect((sent as { player: unknown }).player).toEqual({
    newRequesters: "auto",
    openProfiles: "tailnet",
    trustedProxies: ["192.168.20.10"],
  });

  // the user's own Seerr: nobody there has rights from Loge, so it is about the profiles, too
  (api["GET /api/profiles"] as { ownSeerr: boolean }).ownSeerr = true;
  await page.goto(`${url}/profiles`);
  await page.getByText("everyone who has no user in your Seerr yet").waitFor();
  await choice.getByText('People who are set to "asks first" above still ask first.').waitFor();
  await page.close();
});

it("says why the player shows no profiles where Docker hides the visitors' addresses", async () => {
  const api = answers();
  const list = [
    { id: "doradora", state: "ready", lock: "password" },
    { id: "miamiamia", state: "ready", lock: "pin" },
  ];
  Object.assign(api["GET /api/profiles"] as object, { hidden: true, list });
  const { config } = api["GET /api/config"] as { config: Record<string, unknown> };
  config.profiles = [{ id: "doradora", name: "Dora" }];
  const { page } = await open(390, api);
  await page.goto(`${url}/profiles`);
  const notice = page.locator("#addresses-hidden");
  await notice.getByText("Docker may be hiding who opens the player").waitFor();
  // and what to do about it
  await notice.getByText("give each profile a password with at least 8 characters").waitFor();
  expect(await overflow(page)).toBe(0);
  // done: every profile has one
  list.pop();
  await page.reload();
  await page.getByText("Password, also away from home").first().waitFor();
  expect(await notice.count()).toBe(0);
  await page.close();
});

it("says after a new Loge password whether the player signed out, too", async () => {
  const { page } = await open(390);
  let player: string | undefined;
  await page.route("**/api/auth/change-password", (route) =>
    route.fulfill({ json: { token: null, user: {} }, headers: player ? { "x-loge-player": player } : {} }),
  );
  await page.goto(`${url}/services`);
  await page.getByText("Change your Loge password").click();
  for (const [says, text] of [
    ["signed-out", "The first change also ends older sign-ins there with the login for apps."],
    ["waiting", "The player did not answer. Loge keeps trying"],
    [undefined, "Other browsers are signed out of the panel."],
  ] as const) {
    player = says;
    await page.locator("#pw-current").fill("the old password");
    await page.locator("#pw-new").fill("a better password");
    await page.locator("#pw-again").fill("a better password");
    await page.locator("#pw-change").click();
    const notice = page.locator("#panel-password").getByText("Password changed.");
    await expect.poll(() => notice.textContent()).toContain(text);
    expect(/player/i.test((await notice.textContent()) ?? "")).toBe(says !== undefined);
  }
  await page.close();
});

it("keeps the household's profiles: adds people, sets a PIN and signs a TV in", async () => {
  const api = answers();
  const config = api["GET /api/config"] as { config: Record<string, unknown> };
  config.config.profiles = [{ id: "miamiamia", name: "Mia", newTitles: "ask" }];
  const status = api["GET /api/profiles"] as { list: unknown[] };
  status.list = [{ id: "miamiamia", state: "ready", lock: "open" }];
  api["POST /api/profiles/miamiamia/password"] = { lock: "pin", told: true };
  api["POST /api/profiles/miamiamia/tv"] = { ok: true };
  const { page } = await open(390, api);
  const sent: Record<string, unknown> = {};
  page.on("request", (r) => {
    if (r.method() !== "GET") sent[new URL(r.url()).pathname] = r.postDataJSON();
  });
  await page.goto(`${url}/profiles`);
  const mia = page.locator('[data-profile="Mia"]');
  await mia.getByText("No PIN", { exact: true }).waitFor();

  await mia.getByRole("button", { name: "Set PIN" }).click();
  await mia.getByLabel("PIN or password for Mia").fill("4711");
  status.list = [{ id: "miamiamia", state: "ready", lock: "pin" }];
  await mia.getByRole("button", { name: "Set", exact: true }).click();
  await mia.getByText("PIN, at home only").waitFor();
  expect(sent["/api/profiles/miamiamia/password"]).toEqual({ password: "4711" });

  await mia.getByRole("button", { name: "Connect a TV or phone" }).click();
  await mia.getByLabel("Code for Mia").fill("123 456");
  await mia.getByRole("button", { name: "Connect", exact: true }).click();
  await mia.getByText("The app signs in as Mia").waitFor();
  expect(sent["/api/profiles/miamiamia/tv"]).toEqual({ code: "123456" });
  expect(await overflow(page)).toBe(0);

  // one name added with the button, one only typed: both are saved
  await page.locator("#new-person").fill("Tom");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByLabel("New titles: Tom").selectOption("auto");
  await page.locator("#new-person").fill("Ann");
  await page.locator("#save").click();
  await page.locator("#to-apply").waitFor();
  expect(sent["/api/config"]).toMatchObject({
    profiles: [
      { id: "miamiamia", name: "Mia", newTitles: "ask" },
      { id: expect.stringMatching(/^[a-z0-9]{12}$/), name: "Tom", newTitles: "auto" },
      { id: expect.stringMatching(/^[a-z0-9]{12}$/), name: "Ann", newTitles: "ask" },
    ],
  });
  await page.close();
});

it("shows how each person watches: the address, a code, and what to do there", async () => {
  const api = answers();
  const { config } = api["GET /api/config"] as { config: Record<string, unknown> };
  config.storage = { media: "/srv/media", downloads: "/srv/media/downloads" };
  config.plugins = ["core", "downloads", "requests", "player"];
  config.access = { mode: "domain", domain: "example.org", hosts: { jellyfin: "watch", player: "play" } };
  config.profiles = ["Mia", "Tom", "Ann", "Ben"].map((name) => ({ id: name.toLowerCase(), name, newTitles: "ask" }));
  const status = api["GET /api/profiles"] as Record<string, unknown>;
  status.list = [
    { id: "mia", state: "ready", lock: "open" },
    { id: "tom", state: "ready", lock: "password" },
    { id: "ann", state: "locked", lock: "pin" },
    { id: "ben", state: "new", lock: null },
  ];
  const id = "9f2c".repeat(8);
  const [home, domain] = ["http://192.168.1.20:8090", "https://play.example.org"];
  api["GET /api/access/app"] = {
    serverId: id,
    addresses: [
      { kind: "home", url: home },
      { kind: "domain", url: domain },
    ],
  };
  const jellyfin = service("jellyfin", { plugin: "core", open: "/api/open/jellyfin" });
  api["GET /api/services"] = [jellyfin, service("player", { port: 8090, open: "/api/open/player" })];
  api["GET /api/access/front"] = { taken: [], proxy: null, lan: "192.168.1.20" };
  const { page } = await open(320, api);
  const person = (name: string) => page.locator(`[data-profile="${name}"]`);
  const ask = async (name: string) => {
    await person(name)
      .getByRole("button", { name: `How ${name} watches` })
      .click();
    await person(name).locator(".watch-as").waitFor();
    expect(await overflow(page)).toBe(0);
    return (await person(name).locator(".watch-as").textContent()) ?? "";
  };
  const code = (name: string) => pixels(person(name).locator("svg.qr"));
  const addresses = (name: string) => person(name).locator(".address").allTextContents();

  await page.goto(`${url}/profiles`);
  // without a password at home only: neither the text nor the code leads to the domain first
  expect(await ask("Mia")).toMatch(/Choose Mia\. There is nothing to type\..*at home only/s);
  expect(await addresses("Mia")).toEqual([home]);
  expect(await code("Mia")).toEqual(is(`${home}/#loge=1&id=${id}&at=${domain}`));
  expect(await ask("Tom")).toMatch(/Choose Tom and type the password.*Away from home, type the name, too/s);
  expect(await addresses("Tom")).toEqual([home, domain]);
  expect(await code("Tom")).toEqual(is(`${domain}/#loge=1&id=${id}&at=${home}`));
  // no code to a page that does not let them in
  expect(await ask("Ann")).toMatch(/locked out.*Set a new PIN or password first/s);
  expect(await person("Ann").locator("svg.qr").count()).toBe(0);
  // no account yet: nothing to show
  expect(
    await person("Ben")
      .getByRole("button", { name: /watches/ })
      .count(),
  ).toBe(0);

  // Docker hides who is at home: the player shows no profiles, and without a password nobody gets in
  status.hidden = true;
  await page.reload();
  expect(await ask("Mia")).toMatch(/Set a password with at least 8 characters for Mia first/);
  expect(await ask("Tom")).toMatch(/Sign in as Tom with the password/);
  status.hidden = false;

  // a name being typed is nobody's yet, and what is saved only is not there either
  await page.reload();
  await person("Mia").locator("input").first().fill("Maja");
  // the names are there before what is known of each account
  await page.locator('[data-profile="Maja"]').getByRole("button", { name: "How Mia watches" }).waitFor();
  status.pending = true;
  await page.reload();
  expect(await ask("Mia")).toMatch(/not in use yet\. Apply it first/);
  expect(await person("Mia").locator("svg.qr").count()).toBe(0);
  status.pending = false;

  // the player always asks
  config.player = { newRequesters: "import", openProfiles: "never" };
  await page.reload();
  expect(await ask("Mia")).toMatch(/Set a PIN or password for Mia first/);

  // without the player it is Jellyfin
  config.plugins = ["core", "downloads", "requests"];
  api["GET /api/services"] = [jellyfin];
  await page.reload();
  expect(await ask("Mia")).toMatch(/Sign in as Mia and leave the password empty/);
  expect(await addresses("Mia")).toEqual(["http://192.168.1.20:8096"]);
  expect(await code("Mia")).toEqual(is("http://192.168.1.20:8096"));
  await page.close();
});

it("says what a person may add, in words that fit what is switched on", async () => {
  const { page, api } = await open(320);
  const { config } = api["GET /api/config"] as { config: Record<string, unknown> };
  config.plugins = ["core", "downloads", "requests"];
  config.profiles = [{ id: "miamiamia", name: "Mia", newTitles: "ask" }];
  const note = page.locator("#new-titles");
  await page.goto(`${url}/profiles`);
  await note.getByText("Each request waits in Seerr until you approve it").waitFor();
  expect(await note.textContent()).toMatch(/first person starts with "adds titles at once"/);
  expect(await note.textContent()).not.toMatch(/favourite/);
  // the heading stands above the choice
  await page.getByText("New titles", { exact: true }).waitFor();
  const head = await page.locator(".person.head span").last().boundingBox();
  const select = await page.getByLabel("New titles: Mia").boundingBox();
  expect(Math.abs((head?.x ?? 0) - (select?.x ?? 99))).toBeLessThan(2);
  expect(await overflow(page)).toBe(0);

  // the user's own Seerr decides itself, except about whom Loge makes a user there at their first request
  const status = api["GET /api/profiles"] as { newTitles: boolean; ownSeerr: boolean };
  status.ownSeerr = true;
  for (const [newRequesters, says] of [
    ["import", "Your own Seerr decides here, too"],
    ["auto", "is downloaded without you seeing it first, unless they have a user in your own Seerr already"],
    ["admin", "once you have added them to your own Seerr"],
  ]) {
    config.player = { newRequesters };
    config.plugins = ["core", "downloads", "requests", "player"];
    await page.reload();
    await note
      .getByText(says ?? "")
      .first()
      .waitFor();
    expect(await overflow(page)).toBe(0);
  }
  status.ownSeerr = false;

  config.plugins = ["core", "downloads", "favourites"];
  await page.reload();
  await note.getByText("a film they mark as a favourite is downloaded and kept").waitFor();
  config.plugins = ["core", "downloads"];
  await page.reload();
  await note.getByText("It matters once Requests or Keep favourites is on").waitFor();
  // streaming only: nobody adds anything
  (api["GET /api/profiles"] as { newTitles: boolean }).newTitles = false;
  await page.reload();
  await page.locator("#new-person").waitFor();
  await page.waitForLoadState("networkidle");
  expect(await note.count()).toBe(0);
  await page.close();
});

it("offers a host name for every service that has one, and shows why one was refused", async () => {
  const { page, api } = await open(1280);
  const { config } = api["GET /api/config"] as { config: Record<string, unknown> };
  config.plugins = ["core", "requests", "audiobooks", "player"];
  config.access = { mode: "domain", domain: "example.org", hosts: { jellyfin: "watch", audiobooks: "watch" } };
  api["GET /api/access/targets"] = [
    { key: "jellyfin", title: "Jellyfin", port: 8096, host: "watch" },
    { key: "audiobooks", title: "Audiobookshelf", port: 13378, host: "books" },
    { key: "player", title: "Loge player", port: 8090, host: "play" },
    { key: "panel", title: "Loge panel", port: 8080, host: "loge" },
  ];
  const why = 'access.hosts: jellyfin and audiobooks both use "watch"; each needs its own name';
  await page.route("**/api/access/check", (r) => r.fulfill({ status: 400, json: { error: why } }));
  await page.goto(`${url}/access`);
  expect(await page.getByLabel("Host name for Audiobookshelf").inputValue()).toBe("watch");
  expect(await page.getByLabel("Host name for Loge player").inputValue()).toBe("play");
  await page.locator("#check").click();
  await page.getByText(why).waitFor();
  await page.close();
});

it("says on a server on the internet that the page is not encrypted, before the password is typed", async () => {
  const state = { admin: true, version: "1.0.0", setupDone: true, internet: true };
  const box = url.replace("127.0.0.1", "box.example.org");
  for (const width of [320, 1280]) {
    const { page, api } = await open(width);
    const notice = page.locator("#plain-http");
    api["GET /api/state"] = { ...state, user: null };
    await page.goto(`${box}/login`);
    await notice.getByText("This page is not encrypted").waitFor();
    expect(await overflow(page)).toBe(0);
    await page.locator("#password").waitFor();
    api["GET /api/state"] = { ...state, user: "admin" };
    await page.goto(`${box}/services`);
    await notice.waitFor();
    expect(await overflow(page)).toBe(0);
    // through SSH, as it says itself, and at home
    await page.goto(`${url}/services`);
    await page.locator("h1").waitFor();
    expect(await notice.count()).toBe(0);
    api["GET /api/state"] = { ...state, user: "admin", internet: false };
    await page.goto(`${box}/services`);
    await page.locator("h1").waitFor();
    expect(await notice.count()).toBe(0);
    await page.close();
  }
});

/** What has the keyboard's focus: the id of the element, or its tag and text. */
const focused = (page: Page) =>
  page.evaluate<string>(
    "document.activeElement.id || document.activeElement.tagName + ' ' + document.activeElement.textContent.slice(0, 40)",
  );

it("tells a screen reader what went wrong and what was saved", async () => {
  const { page, api } = await open(1280);
  api["GET /api/state"] = { admin: false, user: null, version: "1.0.0" };
  await page.route("**/api/setup/token", (route) =>
    route.fulfill({ status: 403, json: { error: "wrong setup token" } }),
  );
  await page.goto(`${url}/setup`);
  await page.locator("#token").fill("fixture");
  await page.keyboard.press("Enter");
  await page.getByRole("alert").getByText("wrong setup token").waitFor();

  api["GET /api/state"] = answers()["GET /api/state"];
  await page.goto(`${url}/language`);
  // the status is on the page before its text, or some screen readers miss it
  await page.locator('[role="status"]:empty').first().waitFor({ state: "attached" });
  await page.locator("#save").click();
  await page.getByRole("status").getByText("Saved. Apply to bring").waitFor();
  await page.close();
});

it("tells a screen reader how a run goes, and keeps the focus when its button goes away", async () => {
  const { page, api } = await open(1280);
  api["GET /api/run"] = { running: null, id: null, last: null };
  api["POST /api/apply"] = { started: true, id: "run-1" };
  let end = () => {};
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  await page.route("**/api/run/events", async (route) => {
    await ended;
    const done = { ...last(1), id: "run-1" };
    await route.fulfill({
      contentType: "text/event-stream",
      body: `event: done\ndata: ${JSON.stringify(done)}\n\n`,
    });
  });
  await page.goto(`${url}/apply`);
  await page.locator("#run").focus();
  await page.keyboard.press("Enter");
  await page.getByText("Working…").waitFor();
  const status = page.locator('#run-status[role="status"]');
  expect(await status.textContent()).toBe("Loge is working.");
  expect(await focused(page)).toBe("run-status");
  end();
  await page.locator("#run-failed").waitFor();
  expect(await status.textContent()).toBe("Finished, 1 failed.");
  expect(await focused(page)).toBe("run-status");
  await page.close();
});

it("says that saved changes are not applied yet, instead of the last run's result", async () => {
  const { page, api } = await open(390);
  api["GET /api/run"] = { running: null, id: null, last: last(), pending: true };
  await page.goto(`${url}/apply`);
  await page.locator("#unapplied").getByText("Your saved changes are not applied yet.").waitFor();
  expect(await page.getByText("All green").count()).toBe(0);
  expect(await page.locator("#run.primary").textContent()).toBe("Apply");
  expect(await overflow(page)).toBe(0);
  // the run brings them in: its result counts again
  api["POST /api/apply"] = { started: true, id: "run-1" };
  const done = { ...last(), id: "run-1" };
  await page.route("**/api/run/events", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: `event: done\ndata: ${JSON.stringify(done)}\n\n` }),
  );
  await page.locator("#run").click();
  await page.getByText("All green").waitFor();
  expect(await page.locator("#unapplied").count()).toBe(0);
  // nothing saved since: as before
  api["GET /api/run"] = { running: null, id: null, last: last(), pending: false };
  await page.goto(`${url}/apply`);
  await page.getByText("All green").waitFor();
  expect(await page.locator("#run").textContent()).toBe("Run again");
  expect(await page.locator("#unapplied").count()).toBe(0);
  await page.close();
});

it("says in a sentence what the run is doing, with the images that are there", async () => {
  const { page, api } = await open(390);
  api["GET /api/run"] = { running: "apply", id: "run-1", last: null, pending: false };
  // a stream that stays open, which a fulfilled route cannot give
  await page.addInitScript(`{
    const real = window.fetch;
    window.fetch = (url, init) => String(url) !== "/api/run/events" ? real(url, init) : Promise.resolve(new Response(
      new ReadableStream({ start: (c) => { window.say = (text) => c.enqueue(new TextEncoder().encode(text)); } })));
  }`);
  const say = (event: string, data: string) =>
    page.evaluate(`window.say(${JSON.stringify(`event: ${event}\ndata: ${data}\n\n`)})`);
  await page.goto(`${url}/apply`);
  await page.getByText("Working…").waitFor();
  expect(await page.locator("#run-now").count()).toBe(0);
  await say("log", "[   1s] pull registry.example/fixture/radarr:1.0");
  await say("progress", JSON.stringify({ stage: "images", ready: 3, total: 12, bytes: 1_440_000_000 }));
  await page.locator("#run-now").getByText("Downloading the services: 3 of 12 ready, about 1.4 GB so far.").waitFor();
  const bar = page.getByRole("progressbar", { name: "Services downloaded" });
  expect([await bar.getAttribute("value"), await bar.getAttribute("max")]).toEqual(["3", "12"]);
  expect(await overflow(page)).toBe(0);
  await say("progress", JSON.stringify({ stage: "health" }));
  await page.locator("#run-now").getByText("Waiting until every service answers.").waitFor();
  expect(await bar.count()).toBe(0);
  await page.close();
});

it("says when nothing comes in during a download, and not while Docker unpacks or only waits", async () => {
  const { page, api } = await open(390);
  api["GET /api/run"] = { running: "apply", id: "run-1", last: null, pending: false };
  await page.clock.install();
  await page.addInitScript(`{
    const real = window.fetch;
    window.fetch = (url, init) => String(url) !== "/api/run/events" ? real(url, init) : Promise.resolve(new Response(
      new ReadableStream({ start: (c) => { window.say = (text) => c.enqueue(new TextEncoder().encode(text)); } })));
  }`);
  const images = async (ready: number, bytes: number, loading: boolean) => {
    const data = JSON.stringify({ stage: "images", ready, total: 12, bytes, loading });
    await page.evaluate(`window.say(${JSON.stringify(`event: progress\ndata: ${data}\n\n`)})`);
    await page.locator("#run-now").getByText(`${ready} of 12 ready`).waitFor();
  };
  const quiet = page.locator("#run-quiet");
  await page.goto(`${url}/apply`);
  await page.getByText("Working…").waitFor();
  await images(0, 0, false);
  await page.clock.runFor(60_000);
  expect(await quiet.count()).toBe(0);
  await images(1, 5_000_000, true);
  await page.clock.runFor(25_000);
  await images(2, 6_000_000, true);
  await page.clock.runFor(25_000);
  expect(await quiet.count()).toBe(0);
  await page.clock.runFor(6_000);
  await quiet.getByText("No new data has come in for half a minute").waitFor();
  expect(await overflow(page)).toBe(0);
  // it comes in again; then the last download is through, and the rest is Docker's work
  await images(3, 7_000_000, true);
  await expect.poll(() => quiet.count()).toBe(0);
  await images(4, 8_000_000, false);
  await page.clock.runFor(60_000);
  expect(await quiet.count()).toBe(0);
  await page.close();
});

it("says on Services that missing ones wait for an Apply, and leads there", async () => {
  const { page, api } = await open(390);
  const missing = { state: "missing", status: "", healthy: null };
  api["GET /api/services"] = [service("jellyfin", missing), service("radarr", missing)];
  api["GET /api/run"] = { running: null, id: null, last: null, pending: true };
  await page.goto(`${url}/services`);
  const note = page.locator("#not-applied");
  await note.getByText("2 services are still missing. Apply installs what is missing.").waitFor();
  expect(await overflow(page)).toBe(0);
  await page.locator("#to-apply").click();
  await page.waitForURL("**/apply");
  // one that is missing although everything is applied is another matter
  api["GET /api/run"] = { running: null, id: null, last: last(), pending: false };
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/run")),
    page.getByRole("link", { name: "Services", exact: true }).first().click(),
  ]);
  await page.locator("#svc-stats").waitFor();
  await expect.poll(() => note.count()).toBe(0);
  await page.close();
});

it("says at once when a profile's name is taken, in words for the person who typed it", async () => {
  const { page, api } = await open(390);
  const saved = (api["GET /api/config"] as { config: { admin?: { user: string } } }).config;
  saved.admin = { user: "dora" };
  let sent = 0;
  page.on("request", (r) => {
    if (r.method() === "PUT") sent++;
  });
  await page.goto(`${url}/profiles`);
  const name = page.locator("#new-person");
  const taken = page.locator("#name-taken");
  await name.fill("Dora");
  await page.getByRole("button", { name: "Add me" }).click();
  await taken.getByText("“Dora” is already your login for this panel").waitFor();
  expect(await page.locator("[data-profile]").count()).toBe(0);
  expect(await overflow(page)).toBe(0);
  // typed and not added: saving says the same
  await page.locator("#save").click();
  await taken.waitFor();
  await name.fill("Dora B");
  expect(await taken.count()).toBe(0);
  await name.press("Enter");
  await page.locator('[data-profile="Dora B"]').waitFor();
  await name.fill("dora b");
  await name.press("Enter");
  await taken.getByText("There is already a profile called “dora b”.").waitFor();
  await name.fill("");
  // and for a name that is changed in the list
  await page.getByLabel("Name of Dora B").fill("DORA");
  await page.locator("#save").click();
  await page.getByText("“DORA” is already your login for this panel").waitFor();
  expect(sent).toBe(0);
  await page.close();
});

it("moves the focus to the heading of the next step, not on the first page", async () => {
  const { page, api } = await open(1280);
  const config = api["GET /api/config"] as Record<string, unknown>;
  api["GET /api/config"] = { ...config, setupDone: false, step: "/language" };
  await page.goto(`${url}/language`);
  await page.locator("#save").waitFor();
  expect(await focused(page)).toMatch(/^BODY/);
  await page.locator("#save").focus();
  await page.keyboard.press("Enter");
  await page.waitForURL("**/profiles");
  await expect.poll(() => focused(page)).toMatch(/^H1 /);

  // Sources: the run takes the page's place, and "Change sources" brings the page back
  api["GET /api/config"] = { ...config, setupDone: false, step: "/apply" };
  api["POST /api/apply/auto"] = { started: false, running: null, id: "run-0", last: last(1) };
  await page.goto(`${url}/apply`);
  await page.locator("#back").focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => focused(page)).toBe("H1 Sources");

  api["GET /api/state"] = { admin: false, user: null, version: "1.0.0" };
  api["POST /api/setup/token"] = { ok: true };
  await page.goto(`${url}/setup`);
  await page.locator("#token").fill("fixture");
  await page.keyboard.press("Enter");
  await expect.poll(() => focused(page)).toBe("H1 Admin account");
  await page.close();
});

it("gives the focus back to the button that opened the folder picker", async () => {
  const { page } = await open(1280);
  await page.goto(`${url}/storage`);
  for (const close of ["#pick", "Escape"]) {
    await page.locator("#browse").focus();
    await page.keyboard.press("Enter");
    await page.locator(".picker #pick:enabled").waitFor();
    if (close === "Escape") await page.keyboard.press(close);
    else await page.locator(close).click();
    await page.locator(".picker").waitFor({ state: "detached" });
    expect(await focused(page), close).toBe("browse");
  }
  await page.close();
});

it("adds a language when asked to, not with every arrow key", async () => {
  const { page, api } = await open(1280);
  let sent: { presets: { language: { prefer: string[] } } } | undefined;
  await page.route("**/api/config", (route) => {
    if (route.request().method() === "PUT") sent = route.request().postDataJSON();
    return route.fulfill({ json: api[`${route.request().method()} /api/config`] });
  });
  await page.goto(`${url}/language`);
  const list = page.locator("#prefer li");
  await page.locator("#addlang").focus();
  const before = await list.count();
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  expect(await list.count()).toBe(before);
  const picked = (await page.locator("#addlang option:checked").textContent()) ?? "";
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  expect(await list.count()).toBe(before + 1);
  expect(await list.last().textContent()).toContain(picked);
  expect(await focused(page)).toBe("addlang");
  // picked and forgotten: saved all the same
  await page.locator("#addlang").selectOption("ko");
  await page.locator("#save").click();
  await expect.poll(() => sent?.presets.language.prefer.at(-1)).toBe("ko");
  expect(await list.last().textContent()).toContain("Korean");
  await page.close();
});
