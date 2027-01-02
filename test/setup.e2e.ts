// The built UI, Hono, SQLite, config files and event stream run together on loopback.
// The Docker daemon, external catalogs and service provisioning stay outside this suite.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { chromium, type Page } from "playwright";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { Docker } from "../src/docker.ts";
import { run } from "../src/engine.ts";
import { createApp } from "../src/panel/server.ts";
import { streamProbe } from "../src/probe.ts";
import { closeBrowser } from "./close-browser.ts";

vi.mock("../src/docker.ts", async (original) => ({
  ...(await original<typeof import("../src/docker.ts")>()),
  Docker: class {
    async inspect() {
      return undefined;
    }
    listContainers = vi.fn(async () => []);
    async raw() {
      return {
        status: 200,
        body: Buffer.from(
          JSON.stringify({
            Id: "box",
            Name: "/existing",
            Config: { Image: "jellyfin/jellyfin:12.2" },
            State: { Running: true, Status: "running" },
          }),
        ),
      };
    }
    async readFile() {
      return undefined;
    }
    async info() {
      return {};
    }
    async hasImage() {
      return true;
    }
    async runOnce() {
      return { code: 0, output: "" };
    }
  },
}));
vi.mock("../src/engine.ts", async (original) => ({
  ...(await original<typeof import("../src/engine.ts")>()),
  run: vi.fn(async () => ({
    changed: 0,
    failed: 0,
    seconds: 1,
    results: [{ service: "jellyfin", step: "health", status: "ok" }],
  })),
}));
vi.mock("../src/wire/arr.ts", async (original) => ({
  ...(await original<typeof import("../src/wire/arr.ts")>()),
  arrClient: () => ({
    get: async (path: string) =>
      path === "/indexer/schema"
        ? [
            { name: "Fixture video", protocol: "torrent", capabilities: { categories: [{ id: 2000 }] } },
            { name: "Fixture books", protocol: "torrent", capabilities: { categories: [{ id: 7000 }] } },
          ]
        : [],
  }),
}));
vi.mock("../src/access.ts", async (original) => ({
  ...(await original<typeof import("../src/access.ts")>()),
  dnsCheck: async (hosts: string[]) => hosts.map((host) => ({ host, ok: true, detail: "fixture DNS" })),
  portCheck: async (_docker: Docker, _image: string, hosts: string[]) =>
    hosts.map((host) => ({ host, ok: true, detail: "fixture ports" })),
}));
vi.mock("../src/hardware.ts", async (original) => {
  const o = await original<typeof import("../src/hardware.ts")>();
  const gpus = [{ node: "/dev/dri/renderD128", vendor: "intel" as const, driver: "i915" }];
  return { ...o, detect: async () => ({ gpus, nvidia: { toolkit: false }, ...o.choices(gpus, { toolkit: false }) }) };
});
vi.mock("../src/tailscale.ts", async (original) => ({
  ...(await original<typeof import("../src/tailscale.ts")>()),
  detect: async () => ({ found: false, ok: false }),
}));

vi.mock("../src/wire/aiostreams.ts", async (original) => ({
  ...(await original<typeof import("../src/wire/aiostreams.ts")>()),
  catalog: async () => ({
    services: {
      torbox: {
        name: "Fixture provider",
        signUpText: "[Sign up here](https://signup.example/plans?referral=somebody)",
        credentials: [{ id: "apiKey" }],
      },
    },
    presets: [
      {
        ID: "fixture",
        NAME: "Fixture stream",
        SUPPORTED_RESOURCES: ["stream"],
        SUPPORTED_SERVICES: ["torbox"],
        SUPPORTED_STREAM_TYPES: ["debrid"],
      },
    ],
  }),
}));
vi.mock("../src/debrid.ts", async (original) => ({
  ...(await original<typeof import("../src/debrid.ts")>()),
  checkDebrid: async (_id: string, _name: string, key: string) =>
    key === "fixture-key" ? { ok: true, detail: "Accepted" } : { ok: false, detail: "Rejected" },
}));
vi.mock("../src/probe.ts", async (original) => ({
  ...(await original<typeof import("../src/probe.ts")>()),
  streamProbe: vi.fn(async () => ({ ok: true, detail: "Fixture played" })),
}));

async function createAdmin(page: Page, token: string) {
  const submit = page.locator('button[type="submit"]');
  await page.locator("#token").fill("wrong");
  await submit.click();
  await page.getByText("wrong setup token: take the last one in the log").waitFor();
  await page.locator("#token").fill(token);
  await submit.click();
  await page.locator("#password").fill("wizard-test-only");
  await page.locator("#password2").fill("wizard-test-only");
  await submit.click();
  await page.waitForURL("**/start");
}

async function configureDomain(page: Page) {
  await page.locator('input[name="mode"][value="domain"]').check();
  await page.locator("#domain").fill("fixture.example");
  await page.getByText("Certificate authority", { exact: true }).click();
  await page.locator('input[name="ca"][value="custom"]').check();
  await page.locator("#acmeca").fill("https://ca.example/directory");
  await page.locator("#acmeroot").fill("fixture certificate");
  await page.locator("#check").click();
  await page.getByText(/watch.fixture.example: fixture ports/).waitFor();
}

async function tryInvalidProviderKey(page: Page) {
  // no account yet: the page leads to one; the service's own pages, without the referral codes of AIOStreams' links
  await page.locator('input[name="hasdebrid"][value="new"]').check();
  expect(await page.locator("#debridsteps > li").count()).toBe(1);
  await page.locator("#debrid").selectOption({ label: "Fixture provider (tested with Loge)" });
  expect(await page.locator("#debridsteps > li").count()).toBe(4);
  expect(await page.locator("#debridsignup").getAttribute("href")).toBe("https://torbox.app/subscription");
  expect(await page.locator("#debridkeypage").getAttribute("href")).toBe("https://torbox.app/settings");
  expect(await page.locator("#save").isDisabled()).toBe(true);
  await page.locator("#debridkey").fill("incorrect");
  await page.locator("#save").click();
  await page.getByText(/Rejected/).waitFor();
}

it.each(["download", "books", "hybrid"])("completes and persists the %s wizard", async (mode) => {
  vi.clearAllMocks();
  const dir = mkdtempSync(join(tmpdir(), "loge-wizard-"));
  const docker = new Docker();
  if (mode === "books") {
    vi.mocked(docker.listContainers).mockImplementation(async (filter) =>
      filter
        ? []
        : [
            {
              Id: "box",
              Names: ["/existing"],
              Labels: {},
              State: "running",
              Status: "Up",
              Image: "jellyfin/jellyfin:12.2",
            },
          ],
    );
  }
  const { app, auth, store } = await createApp(dir, docker);
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test server port");
    const url = `http://127.0.0.1:${address.port}/`;
    const browser = await chromium.launch();
    try {
      // a browser in Switzerland: Language and region starts from it
      const page = await (await browser.newContext({ locale: "de-CH", timezoneId: "Europe/Zurich" })).newPage();
      page.setDefaultTimeout(8000);
      const errors: string[] = [];
      const apiErrors: string[] = [];
      page.on("response", (response) => {
        const path = new URL(response.url()).pathname;
        if (path.startsWith("/api/") && response.status() >= 400) apiErrors.push(`${response.status()} ${path}`);
      });
      page.on("pageerror", (e) => errors.push(e.message));
      const next = async (path: string, selector = "#save") => {
        await page.locator(selector).click();
        await page.waitForURL(`**/${path}`);
      };
      await page.goto(url);
      await createAdmin(page, auth.token() ?? "");
      const video = mode !== "books";
      if (mode === "download") {
        await page.locator('input[name="mode"][value="download"]').check();
      } else if (!video) {
        await page.locator("#kind-movies").uncheck();
        await page.locator("#kind-series").uncheck();
        expect(await page.locator("#save").isDisabled()).toBe(true);
        await page.locator("#kind-audiobooks").check();
      } else {
        // no way of watching is picked for the user: two of the three need a paid account
        expect(await page.locator('input[name="mode"]:checked').count()).toBe(0);
        expect(await page.locator("#save").isDisabled()).toBe(true);
        await page.locator("#mode-unanswered").waitFor();
        await page.locator('input[name="mode"][value="hybrid"]').check();
        expect(await page.locator("#mode-unanswered").count()).toBe(0);
      }
      if (video) expect(await page.locator("#plugin-player").isChecked()).toBe(true);
      await next("storage");
      // audiobooks only: the way of watching was never asked, so it does not count as answered
      const answered = store.get<string[]>("panel.touched") ?? [];
      expect(answered.includes("mode")).toBe(video);
      expect(answered).toContain("content");
      await page.locator("#media").fill("/srv/fixture");
      await page.getByRole("button", { name: "Test", exact: true }).click();
      await page.getByRole("button", { name: "Continue", exact: true }).waitFor();
      await next("access");
      // Opening the root again must resume at the server-side checkpoint.
      await page.goto(url);
      await page.waitForURL("**/access");
      // the first run starts at home only
      expect(await page.locator('input[name="mode"][value="lan"]').isChecked()).toBe(true);
      if (mode === "download") {
        await page.locator("#remote-sources summary").click();
        await page.locator("#remote").fill("invalid-address");
        await page.locator("#save").click();
        await page.getByText(/an IP address or a network/).waitFor();
        expect(store.get("panel.step")).toBe("/access");
        await page.locator("#remote").fill("192.0.2.1");
      }
      if (mode === "hybrid") {
        await configureDomain(page);
        expect(store.hasSecret("acme-root.pem")).toBe(false);
      }
      if (video) {
        await next("hardware");
        // the Intel chip it found, picked for the user; in hybrid the user takes the CPU instead, and that choice stays
        await page.locator("#hw-auto").waitFor();
        expect(await page.locator('input[name="transcode"][value="qsv"]').isChecked()).toBe(true);
        if (mode === "hybrid") await page.locator('input[name="transcode"][value="none"]').check();
      }
      await next("language");
      if (mode === "hybrid") {
        // back on Hardware: the saved choice, not the suggestion
        await page.goto(`${url}hardware`);
        await page.locator('input[name="transcode"]').first().waitFor();
        expect(await page.locator('input[name="transcode"][value="none"]').isChecked()).toBe(true);
        expect(await page.locator("#hw-auto").count()).toBe(0);
        await next("language");
      }
      expect(await page.locator("#lang").inputValue()).toBe("de");
      expect(await page.locator("#country").inputValue()).toBe("CH");
      expect(await page.locator("#tz").inputValue()).toBe("Europe/Zurich");
      const steps = page.locator('ol[aria-label="Setup steps"] li');
      if (video) {
        await next("profiles");
        if (mode === "hybrid") {
          await page.locator("#new-person").fill("Mia");
          await page.getByRole("button", { name: "Add me" }).click();
          await page.getByLabel("Name of Mia").waitFor();
        }
        // nothing runs on this host: no "Existing stack" step, straight to Install
        await expect.poll(() => steps.allTextContents()).not.toContain("Existing stack");
        await next("install");
      } else {
        await next("adopt");
        expect(await steps.allTextContents()).toContain("Existing stack");
        expect(await page.locator("#adopt-jellyfin").inputValue()).toBe("existing");
        await page.locator("#jellyfin-key").fill("fixture-jellyfin");
        await next("install");
      }
      expect(await steps.allTextContents()).not.toContain("Apply");
      await page.locator("#run").click();
      if (video) {
        await next("sources", "#next");
        await page.locator("#indexers").waitFor();
        expect(await page.locator("#indexers input:checked, #addons input:checked").count()).toBe(0);
        if (mode === "download") await page.locator('input[name="hasdebrid"][value="no"]').check();
        if (mode === "hybrid") {
          // streaming: the debrid question has no answer until the user gives one
          expect(await page.locator("#save").isDisabled()).toBe(true);
          await tryInvalidProviderKey(page);
          expect(store.hasSecret("debrid.key")).toBe(false);
          await page.locator("#debridkey").fill("fixture-key");
          await page.locator("#save").click();
          await page.getByText(/Accepted/).waitFor();
          // the first Apply of these sources fails; the page says so and tries again on request
          vi.mocked(run).mockResolvedValueOnce({
            changed: 0,
            failed: 1,
            seconds: 1,
            results: [{ service: "radarr", step: "health", status: "failed" }],
          });
        }
        // nothing was ticked before
        expect(await page.locator("#save").isDisabled()).toBe(true);
        for (const list of await page.locator("#indexers, #addons").all()) await list.locator("input").first().check();
        // Sources applies on the same page
        await page.locator("#save").click();
        await page.locator("#run-card").waitFor();
        expect(page.url()).toMatch(/\/sources$/);
        expect(store.get("panel.step")).toBe("/apply");
        if (mode === "hybrid") {
          await page.locator("#run-failed").waitFor();
          expect(await page.locator("#next").count()).toBe(0);
          await page.locator("#run").click();
        }
        await page.locator("#next").waitFor();
        const applied = vi.mocked(run).mock.calls.length;
        // a reload, the root and a second tab show the result; none of them applies again
        await page.reload();
        await page.locator("#run-card #next").waitFor();
        await page.goto(url);
        await page.waitForURL("**/sources");
        await page.locator("#run-card #next").waitFor();
        const other = await page.context().newPage(); // a second tab, signed in
        await other.goto(`${url}apply`);
        await other.waitForURL("**/sources");
        await other.locator("#run-card #next").waitFor();
        await other.close();
        expect(run).toHaveBeenCalledTimes(applied);
      }
      await next("test", "#next");
      expect(run).toHaveBeenCalledTimes(video ? (mode === "hybrid" ? 3 : 2) : 1);
      if (mode === "books") {
        vi.mocked(run).mockResolvedValueOnce({
          changed: 0,
          failed: 1,
          seconds: 1,
          results: [{ service: "jellyfin", step: "health", status: "failed" }],
        });
        await page.locator("#run").click();
        await page.locator("#group-services.bad").waitFor();
        expect(store.get("panel.setupDone")).toBeFalsy();
        expect(await page.locator("#next").count()).toBe(0);
      }
      await page.locator("#run").click();
      await next("services", "#next");
      await page.goto(url);
      await page.waitForURL("**/services");
      await page.locator(video ? "#svc-radarr" : "#svc-audiobookshelf").waitFor();
      expect(store.get("panel.setupDone")).toBe(true);
      const cfg = loadConfig(join(dir, "loge.yaml"));
      if (mode === "hybrid") expect(cfg.profiles).toMatchObject([{ name: "Mia", newTitles: "auto" }]);
      expect(cfg.storage.media).toBe("/srv/fixture");
      expect(cfg.sources.indexers).toEqual(video ? ["Fixture video"] : []);
      expect(cfg.content).toEqual(video ? ["movies", "series"] : []);
      expect(cfg.plugins.includes("player")).toBe(video);
      expect(cfg.sources.streamAddons).toEqual(mode === "hybrid" ? ["fixture"] : []);
      expect(streamProbe).toHaveBeenCalledTimes(mode === "hybrid" ? 1 : 0);
      if (mode === "hybrid") {
        expect(store.secret("debrid.key")).toBe("fixture-key");
        expect(store.secret("acme-root.pem")).toBe("fixture certificate");
        expect(cfg.access.acme?.caRoot).toBe(join(dir, "secrets", "acme-root.pem"));
        expect(cfg.access.domain).toBe("fixture.example");
      }
      if (!video) {
        expect(cfg.adopt.jellyfin?.container).toBe("existing");
        expect(store.secret("jellyfin.apikey")).toBe("fixture-jellyfin");
      }
      if (mode === "download") expect(cfg.access.remote).toEqual(["192.0.2.1"]);
      if (video) expect(cfg.hardware.transcode).toBe(mode === "hybrid" ? "none" : "qsv");
      expect(cfg.locale).toEqual({ language: "de", country: "CH" });
      expect(cfg.timezone).toBe("Europe/Zurich");
      if (video) expect(cfg.presets.language.prefer).toEqual(["original", "de", "en"]);
      expect(apiErrors).toEqual(["403 /api/setup/token", ...(mode === "download" ? ["400 /api/config"] : [])]);
      expect(errors).toEqual([]);
    } finally {
      await closeBrowser(browser);
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("gets through with an optional service that does not start, and with no source at all", async () => {
  vi.clearAllMocks();
  const dir = mkdtempSync(join(tmpdir(), "loge-wizard-"));
  const { app, auth, store } = await createApp(dir, new Docker());
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await once(server, "listening");
  const browser = await chromium.launch();
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(url);
    await createAdmin(page, auth.token() ?? "");
    // everything before Install, as its pages save it
    const saved = await page.evaluate(
      async (json) => {
        const headers = {
          "Content-Type": "application/json",
          "X-Loge-Token": localStorage.getItem("loge.api-token") ?? "",
        };
        return (await fetch("/api/config", { method: "PUT", headers, body: JSON.stringify(json) })).json();
      },
      {
        storage: { media: "/srv/fixture", downloads: "/srv/fixture/downloads" },
        content: ["movies", "series"],
        mode: "download",
        plugins: ["core", "downloads", "requests", "subtitles", "audiobooks", "player"],
        step: "/install",
      },
    );
    expect(saved).toEqual({ valid: true });

    // the session ends on the server while a form is open: signing in on top of it goes on where it was
    await page.goto(`${url}language`);
    await page.locator("#tz").selectOption("Europe/Vienna");
    await page.context().clearCookies();
    await page.locator("#save").click();
    await page.locator("#again-password").fill("wizard-test-only");
    await page.keyboard.press("Enter");
    await page.locator("#sign-in-again").waitFor({ state: "detached" });
    await page.locator("#save").click();
    await page.waitForURL("**/profiles");
    expect(loadConfig(join(dir, "loge.yaml")).timezone).toBe("Europe/Vienna");

    const failing = (...services: string[]) => ({
      changed: 0,
      failed: services.length,
      seconds: 1,
      results: [
        { service: "jellyfin", step: "health", status: "ok" as const },
        ...services.map((service) => ({
          service,
          step: "health",
          status: "failed" as const,
          detail: `${service} exited with code 1`,
        })),
      ],
    });
    const plugins = () => loadConfig(join(dir, "loge.yaml")).plugins;
    // a service Loge needs failed too: no way around it
    vi.mocked(run).mockResolvedValueOnce(failing("audiobookshelf", "radarr"));
    await page.goto(`${url}install`);
    await page.locator("#run").click();
    await page.locator("#run-failed").waitFor();
    expect(await page.locator("#skip").count()).toBe(0);
    // the optional one alone: the reason stays on screen, and one click goes on without it
    vi.mocked(run).mockResolvedValueOnce(failing("audiobookshelf", "player"));
    await page.locator("#run").click();
    await page.locator("#skip").waitFor();
    expect(await page.locator("#skip").textContent()).toBe(
      "Continue without audiobooks and podcasts and Loge's player",
    );
    await page.getByText("films and series play in Jellyfin").waitFor();
    await page.getByText("audiobookshelf exited with code 1").waitFor();
    expect(await page.locator("#next").count()).toBe(0);
    await page.locator("#skip").click();
    await page.waitForURL("**/sources");
    expect(plugins()).toEqual(["core", "downloads", "requests", "subtitles"]);
    expect(run).toHaveBeenCalledTimes(3);
    expect(vi.mocked(run).mock.lastCall?.[1].plugins).not.toContain("audiobooks");

    // no source: nothing is ticked, and only the button that says so goes on, without an answer about a debrid account
    await page.locator("#indexers input").first().waitFor();
    expect(await page.locator("#indexers input:checked").count()).toBe(0);
    expect(await page.locator("#save").isDisabled()).toBe(true);
    await page
      .locator("#no-source")
      .getByText(/Movies and TV/)
      .waitFor();
    await page.locator("#nosource").click();
    await page.locator("#run-card #next").waitFor();
    await page.getByText("No source for now").waitFor();
    expect(loadConfig(join(dir, "loge.yaml")).sources).toEqual({ indexers: [], streamAddons: [] });
    // the same choice when coming back to change it
    await page.locator("#back").click();
    expect(await page.locator("#nosource").isEnabled()).toBe(true);
    await page.reload();
    await page.locator("#run-card #next").click();
    await page.waitForURL("**/test");

    // the final test too: applied on Sources, where another one fails, and back here
    vi.mocked(run).mockResolvedValueOnce(failing("seerr")).mockResolvedValueOnce(failing("bazarr"));
    await page.locator("#run").click();
    await page.locator("#skip").click();
    await page.waitForURL("**/sources");
    await page.locator("#run-card #skip").click();
    await page.waitForURL("**/test");
    expect(plugins()).toEqual(["core", "downloads"]);
    await page.locator("#run").click();
    await page.locator("#next").click();
    await page.waitForURL("**/services");
    expect(store.get("panel.setupDone")).toBe(true);
  } finally {
    await closeBrowser(browser);
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
