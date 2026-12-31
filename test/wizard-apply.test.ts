// The wizard's Apply after Sources starts once per saved configuration (POST /api/apply/auto): a reload, a second tab
// or a final test after it starts nothing; saving again does. And which sections a person saved (`touched`), so the
// wizard may suggest a value only where none was chosen.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Docker } from "../src/docker.ts";
import { run } from "../src/engine.ts";
import { recoverInterruptedRun } from "../src/panel/runner.ts";
import { createApp } from "../src/panel/server.ts";
import { Store } from "../src/secrets.ts";

vi.mock("../src/engine.ts", async (original) => ({
  ...(await original<typeof import("../src/engine.ts")>()),
  run: vi.fn(async () => ({ changed: 1, failed: 0, seconds: 0, results: [] })),
}));

process.env.NODE_ENV = "production";
const dir = mkdtempSync(join(tmpdir(), "loge-wizard-apply-"));
const fakeDocker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
let me: Record<string, string>;
let app: Awaited<ReturnType<typeof createApp>>["app"];

type Auto = { started: boolean; running: string | null; id: string | null; last: { id: string; rev: number } | null };
const req = (method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: me, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const auto = async () => (await (await req("POST", "/api/apply/auto")).json()) as Auto;
const config = async () =>
  (await (await req("GET", "/api/config")).json()) as { touched: string[]; rev: number; step: string | null };
/** until the run in progress has ended */
const settled = async () => {
  for (let i = 0; i < 50; i++) {
    const r = (await (await req("GET", "/api/run")).json()) as { running: string | null };
    if (!r.running) return;
    await new Promise((x) => setTimeout(x, 10));
  }
  throw new Error("run did not end");
};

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
});

describe("the sections a person saved", () => {
  it("starts empty and grows with every saved page; the schema's defaults do not count", async () => {
    expect((await config()).touched).toEqual([]);
    await req("PUT", "/api/config", { content: ["movies"], mode: "download", plugins: ["core", "downloads"] });
    await req("PUT", "/api/config", { storage: { media: "/srv/m", downloads: "/srv/m/dl" }, step: "/access" });
    const c = await config();
    expect(c.touched.sort()).toEqual(["content", "mode", "plugins", "storage"]);
    // the file now holds every section with its default, but only these were chosen
    expect(c.touched).not.toContain("hardware");
    expect(c.touched).not.toContain("locale");
  });

  it("counts everything as chosen in a configuration from before the list existed", async () => {
    new Store(dir).set("panel.touched", undefined);
    expect((await config()).touched).toContain("hardware");
    await req("PUT", "/api/config", { hardware: { transcode: "qsv" } });
    expect((await config()).touched).toContain("locale");
  });
});

describe("the wizard's Apply", () => {
  it("runs once for a saved configuration, follows a run that goes, and runs again after a change", async () => {
    vi.mocked(run).mockClear();
    let finish = () => {};
    vi.mocked(run).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ changed: 1, failed: 0, seconds: 0, results: [] });
        }),
    );
    await req("PUT", "/api/config", { sources: { indexers: [], streamAddons: [] }, step: "/apply" });
    const first = await auto();
    expect(first).toMatchObject({ started: true, running: "apply" });
    // a second tab while it runs: the same run
    const second = await auto();
    expect(second).toMatchObject({ started: false, running: "apply", id: first.id });
    finish();
    await settled();
    // a reload afterwards: its result, no new run
    const third = await auto();
    expect(third).toMatchObject({ started: false, running: null, id: first.id, last: { id: first.id } });
    expect(third.last?.rev).toBe((await config()).rev);
    expect(run).toHaveBeenCalledTimes(1);

    // a final test in between does not make the same settings apply again
    expect((await req("POST", "/api/test")).status).toBe(200);
    await settled();
    expect((await auto()).started).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);

    // a checkpoint alone changes nothing to apply
    await req("PUT", "/api/config", { step: "/apply" });
    expect((await auto()).started).toBe(false);
    // nor do the same sources saved again (a second tab, Continue twice)
    await req("PUT", "/api/config", { sources: { indexers: [], streamAddons: [] }, step: "/apply" });
    expect((await auto()).started).toBe(false);

    // changed sources: applied again
    await req("PUT", "/api/config", { sources: { indexers: ["x"], streamAddons: [] }, step: "/apply" });
    const after = await auto();
    expect(after.started).toBe(true);
    expect(after.id).not.toBe(first.id);
    await settled();
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("says that saved changes are not applied, until a run started with them", async () => {
    const pending = async () => ((await (await req("GET", "/api/run")).json()) as { pending: boolean }).pending;
    expect(await pending()).toBe(false);
    await req("PUT", "/api/config", { hardware: { transcode: "vaapi" } });
    expect(await pending()).toBe(true);
    // the same settings saved again change nothing about that
    await req("PUT", "/api/config", { hardware: { transcode: "vaapi" } });
    expect(await pending()).toBe(true);
    await req("POST", "/api/apply");
    await settled();
    expect(await pending()).toBe(false);
    // a final test brings the services in line as well
    await req("PUT", "/api/config", { hardware: { transcode: "qsv" } });
    expect(await pending()).toBe(true);
    await req("POST", "/api/test");
    await settled();
    expect(await pending()).toBe(false);
    await req("POST", "/api/apply");
    await settled();
  });

  it("shows a failed result instead of trying again by itself", async () => {
    vi.mocked(run).mockResolvedValueOnce({
      changed: 0,
      failed: 1,
      seconds: 0,
      results: [{ service: "radarr", step: "health", status: "failed" }],
    });
    await req("PUT", "/api/config", { sources: { indexers: ["y"], streamAddons: [] }, step: "/apply" });
    const a = await auto();
    expect(a.started).toBe(true);
    await settled();
    const b = await auto();
    expect(b).toMatchObject({ started: false, last: { id: a.id, failed: 1 } });
    // the user's "Try again" is an ordinary Apply
    expect((await req("POST", "/api/apply")).status).toBe(200);
    await settled();
  });

  it("does not start again after a restart cut its run off", async () => {
    let started = () => {};
    const going = new Promise<void>((r) => {
      started = r;
    });
    vi.mocked(run).mockImplementationOnce(() => {
      started();
      return new Promise(() => {});
    });
    await req("PUT", "/api/config", { sources: { indexers: ["z"], streamAddons: [] }, step: "/apply" });
    const a = await auto();
    await going;
    // the panel restarts: a fresh app on the same data
    expect(recoverInterruptedRun(new Store(dir))).toBe(true);
    app = (await createApp(dir, fakeDocker)).app;
    const b = await auto();
    expect(b).toMatchObject({ started: false, running: null, id: a.id, last: { id: a.id, failed: 1 } });
  });

  it("repairs the Apply's own result when a restart came between the two writes", () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "loge-wizard-apply-")));
    const done = {
      id: "run-2",
      kind: "apply",
      at: "2026-12-01T10:00:00.000Z",
      seconds: 1,
      failed: 1,
      changed: 0,
      results: [],
      rev: 4,
    };
    store.set("panel.lastApply", { ...done, id: "run-1", failed: 0 });
    store.set("panel.lastRun", done);
    store.set("panel.currentRun", { id: "run-2", kind: "apply", at: done.at, rev: 4 });
    expect(recoverInterruptedRun(store)).toBe(false);
    expect(store.get("panel.lastApply")).toEqual(done);
    expect(store.get("panel.currentRun")).toBeUndefined();
  });
});
