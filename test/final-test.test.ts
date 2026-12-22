// The final test's streaming check: streaming that is on without anything to stream from must not pass as "skipped",
// and an install without streaming has no streaming check at all.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { JELLYFIN_KEY_FOR } from "../src/adopt/report.ts";
import type { Docker } from "../src/docker.ts";
import { createApp } from "../src/panel/server.ts";
import { streamProbe } from "../src/probe.ts";
import { Store } from "../src/secrets.ts";
import { vpnProbe } from "../src/wire/vpn.ts";

vi.mock("../src/engine.ts", async (original) => ({
  ...(await original<typeof import("../src/engine.ts")>()),
  makeCtx: vi.fn(async () => ({})),
  run: vi.fn(async () => ({ changed: 0, failed: 0, seconds: 0, results: [] })),
}));
vi.mock("../src/probe.ts", async (original) => ({
  ...(await original<typeof import("../src/probe.ts")>()),
  streamProbe: vi.fn(async () => ({ ok: true, detail: "Fixture played" })),
}));
vi.mock("../src/wire/vpn.ts", async (original) => ({
  ...(await original<typeof import("../src/wire/vpn.ts")>()),
  vpnProbe: vi.fn(async () => ({ ok: true, detail: "nothing gets out" })),
}));

process.env.NODE_ENV = "production";
const dir = mkdtempSync(join(tmpdir(), "loge-final-test-"));
const fakeDocker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
let me: Record<string, string>;
let app: Awaited<ReturnType<typeof createApp>>["app"];

type Last = { failed: number; checks: { name: string; ok: boolean; detail: string }[] };
const req = (method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: me, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** Save these sections, run the final test, and return its result. */
async function finalTest(sections: Record<string, unknown>): Promise<Last> {
  new Store(dir).set("panel.setupDone", undefined);
  expect((await req("PUT", "/api/config", sections)).status).toBe(200);
  expect((await req("POST", "/api/test")).status).toBe(200);
  for (let i = 0; i < 100; i++) {
    const r = (await (await req("GET", "/api/run")).json()) as { running: string | null; last: Last };
    if (!r.running) return r.last;
    await new Promise((x) => setTimeout(x, 10));
  }
  throw new Error("run did not end");
}
const done = () => new Store(dir).get("panel.setupDone") === true;
const streaming = { content: ["movies"], mode: "streaming", plugins: ["core", "streaming"] };

beforeAll(async () => {
  const made = await createApp(dir, fakeDocker);
  app = made.app;
  const post = (path: string, body: unknown, cookie = "") =>
    app.request(path, { method: "POST", headers: { ...H, Cookie: cookie }, body: JSON.stringify(body) });
  const cookieOf = (r: Response) =>
    r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  const setup = cookieOf(await post("/api/setup/token", { token: made.auth.token() }));
  const admin = await post("/api/setup/admin", { user: "admin", password: "correct horse" }, setup);
  const { apiToken } = (await admin.json()) as { apiToken: string };
  me = { ...H, Cookie: cookieOf(admin), "X-Loge-Token": apiToken };
  await req("PUT", "/api/config", { storage: { media: "/srv/m", downloads: "/srv/m/dl" } });
});

describe("the final test with streaming", () => {
  it("fails when streaming is on and there is no stream add-on, and says what to do", async () => {
    vi.mocked(streamProbe).mockClear();
    const last = await finalTest({ ...streaming, sources: { indexers: [], streamAddons: [] } });
    const check = last.checks.find((x) => /stream/i.test(x.name));
    expect(check?.ok).toBe(false);
    expect(check).toMatchObject({ optional: true });
    expect(check?.detail).toMatch(/Sources/);
    expect(check?.detail).toMatch(/Download only/);
    expect(check?.detail).not.toMatch(/skipped/);
    expect(last.failed).toBe(1);
    expect(streamProbe).not.toHaveBeenCalled();
    expect(done()).toBe(false);
  });

  it("does not ask for a debrid account that is there already", async () => {
    const last = await finalTest({
      ...streaming,
      sources: { indexers: [], streamAddons: [], debrid: { provider: "fixture-debrid" } },
    });
    const check = last.checks.find((x) => x.name === "streaming has a source");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toMatch(/Pick at least one stream add-on on Sources/);
    expect(check?.detail).not.toMatch(/Add a debrid account/);
  });

  it("plays the probe title with stream add-ons but no debrid account, and names the account when that fails", async () => {
    vi.mocked(streamProbe).mockResolvedValueOnce({ ok: false, detail: "Fixture Film: no streams" });
    const failed = await finalTest({ ...streaming, sources: { indexers: [], streamAddons: ["fixture-addon"] } });
    const check = failed.checks.find((x) => x.name === "probe title plays");
    expect(check).toMatchObject({ ok: false, optional: true });
    expect(failed.checks.filter((x) => x.name !== "probe title plays").some((x) => "optional" in x)).toBe(false);
    expect(check?.detail).toMatch(/Fixture Film: no streams/);
    expect(check?.detail).toMatch(/debrid account/);
    expect(done()).toBe(false);

    // the same sources again: saved once more so the run is a new one
    const passed = await finalTest({ ...streaming, sources: { indexers: [], streamAddons: ["fixture-addon"] } });
    expect(passed.checks.find((x) => x.name === "probe title plays")).toMatchObject({ ok: true });
    expect(passed.failed).toBe(0);
    expect(done()).toBe(true);
  });

  it("has no streaming check when streaming is off", async () => {
    vi.mocked(streamProbe).mockClear();
    const last = await finalTest({
      content: ["movies"],
      mode: "download",
      plugins: ["core", "downloads"],
      sources: { indexers: [], streamAddons: [] },
    });
    expect(last.checks.map((x) => x.name)).toEqual(["services healthy", "nothing left to change"]);
    expect(streamProbe).not.toHaveBeenCalled();
    expect(vpnProbe).not.toHaveBeenCalled();
    expect(done()).toBe(true);
  });
});

describe("the final test with a VPN", () => {
  const vpn = {
    content: ["movies"],
    mode: "download",
    plugins: ["core", "downloads"],
    sources: { vpn: { provider: "nordvpn", country: "CH" } },
    secrets: { vpnLogin: { user: "fixture", password: "fixture" } },
  };

  it("is only passed when nothing gets out next to it", async () => {
    vi.mocked(vpnProbe).mockResolvedValueOnce({ ok: false, detail: "Something got out" });
    const failed = await finalTest(vpn);
    const check = failed.checks.find((x) => x.name === "downloads only through the VPN");
    expect(check).toEqual({ name: "downloads only through the VPN", ok: false, detail: "Something got out" });
    expect(done()).toBe(false);

    vi.mocked(vpnProbe).mockRejectedValueOnce(new Error("NordVPN does not accept the login"));
    expect((await finalTest(vpn)).checks.at(-1)).toMatchObject({ ok: false, detail: expect.stringMatching(/login/) });

    expect((await finalTest(vpn)).failed).toBe(0);
    expect(done()).toBe(true);
  });
});

// Saving a pasted Jellyfin key also notes which container it is for: the Existing stack page calls a key "saved"
// for that container only (test/port-clash.test.ts has the report's side).
describe("a pasted Jellyfin key", () => {
  it("is noted for the container it was pasted for", async () => {
    const r = await req("PUT", "/api/config", {
      adopt: { jellyfin: { container: "my-jellyfin", connect: true } },
      secrets: { jellyfinKey: "fixture-key" },
    });
    expect(r.status).toBe(200);
    expect(new Store(dir).get(JELLYFIN_KEY_FOR)).toBe("my-jellyfin");
  });
});
