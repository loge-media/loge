// "Not applied yet" (GET /api/run, /api/profiles) after the runs that do not start on the Apply page: the one after an
// update or rollback, and `loge apply`. What counts is the configuration the run read, not what is saved when it ends.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { versions } from "../src/catalog.ts";
import type { Docker } from "../src/docker.ts";
import { run } from "../src/engine.ts";
import { acquireRunLock } from "../src/lock.ts";
import { type RunSummary, recordCliRun, recoverInterruptedRun } from "../src/panel/runner.ts";
import { createApp, finishUpdate } from "../src/panel/server.ts";
import { Store } from "../src/secrets.ts";
import { readPlan, writePlan } from "../src/update.ts";

const ok = { changed: 1, failed: 0, seconds: 0, results: [] };
vi.mock("../src/engine.ts", async (original) => ({
  ...(await original<typeof import("../src/engine.ts")>()),
  run: vi.fn(),
  // no Docker needed: the pages asked here list no profiles, and the final test's probe is the one below
  makeCtx: vi.fn(async () => ({ config: { plugins: [] } })),
}));
vi.mock("../src/wire/household.ts", async (original) => ({
  ...(await original<typeof import("../src/wire/household.ts")>()),
  status: async () => [],
}));
/** The final test's probe title: `probing` is what happens while it plays, after the run has given its lock back. */
let probing = async () => {};
vi.mock("../src/probe.ts", async (original) => ({
  ...(await original<typeof import("../src/probe.ts")>()),
  streamProbe: async () => {
    await probing();
    return { ok: true, detail: "played" };
  },
}));
/** The engine, as far as these runs see it: `during` happens while it works, `record` is called under its lock. */
let during = async () => {};
let result: Omit<RunSummary, "kind" | "at"> = ok;

process.env.NODE_ENV = "production";
const docker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
let dir: string;
let made: Awaited<ReturnType<typeof createApp>>;
let me: Record<string, string>;

const req = async <T>(method: string, path: string, body?: unknown) => {
  const r = await made.app.request(path, {
    method,
    headers: me,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
};
const save = (transcode: "vaapi" | "qsv" | "none") => req("PUT", "/api/config", { hardware: { transcode } });
const pending = async () => (await req<{ pending: boolean }>("GET", "/api/run")).pending;
const profilesPending = async () => (await req<{ pending: boolean }>("GET", "/api/profiles")).pending;
const ended = () => vi.waitFor(() => expect(made.runner.running).toBe(false));
const apply = async () => {
  await req("POST", "/api/apply");
  await ended();
};

beforeEach(async () => {
  during = async () => {};
  probing = async () => {};
  result = ok;
  vi.mocked(run).mockReset();
  vi.mocked(run).mockImplementation(async (_dir, _config, _log, _skip, opts) => {
    await during();
    opts?.record?.(result);
    return result;
  });
  dir = mkdtempSync(join(tmpdir(), "loge-applied-"));
  made = await createApp(dir, docker);
  const post = (path: string, body: unknown, cookie = "") =>
    made.app.request(path, { method: "POST", headers: { ...H, Cookie: cookie }, body: JSON.stringify(body) });
  const cookieOf = (r: Response) =>
    r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  const setup = cookieOf(await post("/api/setup/token", { token: made.auth.token() }));
  const admin = await post("/api/setup/admin", { user: "admin", password: "correct horse" }, setup);
  const { apiToken } = (await admin.json()) as { apiToken: string };
  me = { ...H, Cookie: cookieOf(admin), "X-Loge-Token": apiToken };
  await req("PUT", "/api/config", {
    content: ["movies"],
    mode: "download",
    plugins: ["core", "downloads"],
    storage: { media: "/srv/m", downloads: "/srv/m/dl" },
  });
  await apply();
  expect(await pending()).toBe(false);
});

describe.each(["update", "rollback"] as const)("the run after an %s", (kind) => {
  const finish = async () => {
    writePlan(dir, {
      kind,
      from: "0.0.1",
      to: versions.loge,
      fromImage: "a",
      toImage: "b",
      container: "loge",
      backup: "b1",
      status: "applying",
      log: [],
      at: "t",
    });
    await finishUpdate(dir, docker, made.runner, 1);
    await vi.waitFor(() => expect(readPlan(dir)?.status).not.toBe("applying"));
    await ended();
  };

  it("applies what was saved before it", async () => {
    await save("vaapi");
    expect(await pending()).toBe(true);
    await finish();
    expect(await pending()).toBe(false);
    expect(await profilesPending()).toBe(false);
    // and a change after it waits again
    await save("qsv");
    expect(await pending()).toBe(true);
  });

  it("does not have what was saved after it read the settings", async () => {
    // another process works: the run waits for it, with the configuration it has read
    const lock = acquireRunLock(dir, "job x");
    const done = finish();
    await save("vaapi");
    lock.release();
    await done;
    expect(vi.mocked(run).mock.lastCall?.[1].hardware.transcode).not.toBe("vaapi");
    expect(await pending()).toBe(true);
    expect(await profilesPending()).toBe(true);
  });

  it("changes nothing about it when it fails: its failure is on Updates, not where one applies", async () => {
    result = { ...ok, failed: 1, results: [{ service: "radarr", step: "health", status: "failed" }] };
    await finish();
    expect(await pending()).toBe(false);
    await save("vaapi");
    await finish();
    expect(await pending()).toBe(true);
    expect(made.runner.last()).toMatchObject({ kind, failed: 1 });
    // the final test applies the same settings, and another update that fails does not take that back
    result = ok;
    await req("POST", "/api/test");
    await ended();
    expect(await pending()).toBe(false);
    result = { ...ok, failed: 1 };
    await finish();
    expect(await pending()).toBe(false);
  });

  it("is the last word when `loge apply` came between two of its tries", async () => {
    await save("vaapi");
    let tries = 0;
    vi.mocked(run).mockImplementation(async (_dir, _config, _log, _skip, opts) => {
      const res = tries++ ? ok : { ...ok, failed: 1 };
      opts?.record?.(res);
      // the lock is free until the next try
      if (tries === 1) recordCliRun(new Store(dir), { ...ok, rev: -1 });
      return res;
    });
    await finish();
    expect(tries).toBe(2);
    expect(await pending()).toBe(false);
  });
});

describe("the profiles' page", () => {
  const people = { service: "jellyfin", step: "household profiles", status: "ok" } as const;
  const test = async () => {
    await req("POST", "/api/test");
    await ended();
  };

  it("keeps the last word about the profiles when a run ends before it got to them", async () => {
    result = { ...ok, results: [people] };
    await apply();
    expect(await profilesPending()).toBe(false);
    result = { ...ok, failed: 1, results: [{ service: "storage", step: "mount", status: "failed" }] };
    await test();
    expect(await profilesPending()).toBe(false);
    result = {
      ...ok,
      failed: 1,
      results: [
        { service: "radarr", step: "health", status: "failed" },
        { ...people, status: "skipped" },
      ],
    };
    await test();
    expect(await profilesPending()).toBe(false);
    // new settings that never got there are not in place, whatever the Apply page says
    await save("vaapi");
    await test();
    expect(await pending()).toBe(false);
    expect(await profilesPending()).toBe(true);
    result = { ...ok, results: [people] };
    await test();
    expect(await profilesPending()).toBe(false);
    // and one that got there and failed is
    result = { ...ok, failed: 1, results: [{ ...people, status: "failed" }] };
    await test();
    expect(await profilesPending()).toBe(true);
    // which one that does not get there does not take back
    result = { ...ok, failed: 1 };
    await test();
    expect(await profilesPending()).toBe(true);
  });
});

describe("loge apply", () => {
  const argv = process.argv;
  afterEach(() => {
    process.argv = argv;
    vi.restoreAllMocks();
  });
  /** src/main.ts as the command line runs it, in this process: the engine is the one above. */
  const cli = async (...args: string[]) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const exited = new Promise<number>((resolve) => {
      vi.spyOn(process, "exit").mockImplementation(((code: number) => resolve(code)) as never);
    });
    process.argv = [argv[0] as string, "loge", "apply", "--data", dir, ...args];
    vi.resetModules();
    vi.doMock("../src/engine.ts", () => ({ run }));
    await import("../src/main.ts");
    const code = await exited;
    process.removeAllListeners("SIGINT");
    process.removeAllListeners("SIGTERM");
    return code;
  };

  it("applies what the panel saved, and later changes wait", async () => {
    await save("vaapi");
    expect(await cli()).toBe(0);
    expect(await pending()).toBe(false);
    await save("qsv");
    expect(await pending()).toBe(true);
    expect(await profilesPending()).toBe(true);
  });

  it("does not have what was saved while it ran", async () => {
    during = async () => {
      await save("vaapi");
    };
    expect(await cli()).toBe(0);
    expect(await pending()).toBe(true);
  });

  it("with the panel's own file named, also through a link, is the same", async () => {
    const link = join(mkdtempSync(join(tmpdir(), "loge-link-")), "data");
    symlinkSync(dir, link);
    await save("vaapi");
    expect(await cli("--config", join(link, "loge.yaml"))).toBe(0);
    expect(await pending()).toBe(false);
  });

  it("with another file does not count as the panel's settings", async () => {
    const other = join(dir, "other");
    mkdirSync(other);
    writeFileSync(
      join(other, "loge.yaml"),
      "version: 1\nadmin: { user: admin, passwordFile: /data/secrets/admin.pass }\nstorage: { media: /srv/m, downloads: /srv/m/dl }\n",
    );
    await save("vaapi");
    expect(await cli("--config", join(other, "loge.yaml"))).toBe(0);
    expect(await pending()).toBe(true);
    await apply();
    expect(await pending()).toBe(false);
    // now the services follow the other file, and the panel's settings wait for an Apply
    expect(await cli("--config", join(other, "loge.yaml"), "--skip-wire")).toBe(0);
    expect(await pending()).toBe(true);
  });

  it("that ends while the final test plays its probe title has the last word", async () => {
    await req("PUT", "/api/config", {
      mode: "streaming",
      plugins: ["core", "streaming"],
      sources: { streamAddons: ["example-addon"] },
    });
    const other = join(mkdtempSync(join(tmpdir(), "loge-other-")), "loge.yaml");
    writeFileSync(
      other,
      "version: 1\nadmin: { user: admin, passwordFile: /data/secrets/admin.pass }\nstorage: { media: /srv/m, downloads: /srv/m/dl }\n",
    );
    let played = () => {};
    const playing = new Promise<void>((started) => {
      probing = () => {
        started();
        return new Promise((r) => {
          played = r;
        });
      };
    });
    await req("POST", "/api/test");
    await playing;
    expect(await cli("--config", other)).toBe(0);
    expect(await pending()).toBe(true);
    played();
    await ended();
    expect(made.runner.last()).toMatchObject({ kind: "test", checks: expect.anything() });
    expect(await pending()).toBe(true);
    expect(await profilesPending()).toBe(true);
    // the next final test brings the panel's settings back
    probing = async () => {};
    await req("POST", "/api/test");
    await ended();
    expect(await pending()).toBe(false);
  });

  it("before a restart that cut the final test's probe off has the last word, too", async () => {
    await save("vaapi");
    const store = new Store(dir);
    store.set("panel.currentRun", { id: "t", kind: "test", at: new Date(Date.now() - 60_000).toISOString(), rev: 2 });
    recordCliRun(store, { ...ok, rev: -1 });
    expect(recoverInterruptedRun(store)).toBe(true);
    expect(await pending()).toBe(true);
  });

  it("with --skip-wire changes nothing about it: only the containers follow", async () => {
    expect(await cli("--skip-wire")).toBe(0);
    expect(await pending()).toBe(false);
    await save("vaapi");
    expect(await cli("--skip-wire")).toBe(0);
    expect(await pending()).toBe(true);
  });

  it("counts like a failed Apply when it fails", async () => {
    await save("vaapi");
    result = { ...ok, failed: 1, results: [{ service: "radarr", step: "health", status: "failed" }] };
    expect(await cli()).toBe(1);
    expect(await pending()).toBe(false);
    expect(made.runner.last()).toMatchObject({ source: "cli", failed: 1 });
  });

  it("does not make the wizard skip its own Apply", async () => {
    await save("vaapi");
    expect(await cli()).toBe(0);
    expect(await req("POST", "/api/apply/auto")).toMatchObject({ started: true });
    await ended();
    expect(await req("POST", "/api/apply/auto")).toMatchObject({ started: false, last: { source: "panel" } });
  });
});
