// "Not applied yet" (GET /api/run, /api/profiles) after the runs that do not start on the Apply page: the one after an
// update or rollback, and `loge apply`. What counts is the configuration the run read, not what is saved when it ends.
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { portableState } from "../src/backup.ts";
import { versions } from "../src/catalog.ts";
import type { StepResult } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { run } from "../src/engine.ts";
import { acquireRunLock } from "../src/lock.ts";
import { Runner, type RunSummary, recordCliRun, recoverInterruptedRun } from "../src/panel/runner.ts";
import { createApp, finishUpdate } from "../src/panel/server.ts";
import { Store } from "../src/secrets.ts";
import { readPlan, writePlan } from "../src/update.ts";
import { backupData, restoreData } from "../src/update-copy.ts";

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
let probed = { ok: true, detail: "played" };
vi.mock("../src/probe.ts", async (original) => ({
  ...(await original<typeof import("../src/probe.ts")>()),
  streamProbe: async () => {
    await probing();
    return probed;
  },
}));
const early = { ...ok, failed: 1, results: [{ service: "storage", step: "mount", status: "failed" }] } as const;
/** `loge apply --config <another file>` in another process: it ends, and saves, at once. */
const otherFile = () => recordCliRun(new Store(dir), ok, new Date(), undefined, -1);
/** The engine, as far as these runs see it: `during` happens while it works, `record` is called under its lock. */
let during = async () => {};
let result: Omit<RunSummary, "kind" | "at" | "results"> & { results: readonly StepResult[] } = ok;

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
const finalTest = async () => {
  await req("POST", "/api/test");
  await ended();
};
/** The answer for an uptime monitor, from a panel that has just started; no container is there. */
const health = async () =>
  (await (await createApp(dir, docker)).app.request("/api/health/stack", { headers: H })).status;
/** state.json refuses what `which` says, as on a full disk, until the function this returns is called */
const refuse = (which: (values: Record<string, unknown>) => boolean) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const real = Store.prototype.setAll;
  const spy = vi.spyOn(Store.prototype, "setAll").mockImplementation(function (this: Store, values) {
    if (which(values)) throw new Error("no space left on device");
    real.call(this, values);
  });
  return () => spy.mockRestore();
};

afterEach(() => {
  vi.restoreAllMocks();
});
beforeEach(async () => {
  during = async () => {};
  probing = async () => {};
  probed = { ok: true, detail: "played" };
  result = ok;
  vi.mocked(run).mockReset();
  vi.mocked(run).mockImplementation(async (_dir, _config, _log, _skip, opts) => {
    await during();
    const res = { ...result, results: [...result.results] };
    opts?.record?.(res);
    return res;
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

  it("has what was saved while it waited for another process", async () => {
    const lock = acquireRunLock(dir, "job x");
    const done = finish();
    await save("vaapi");
    lock.release();
    await done;
    expect(vi.mocked(run).mock.lastCall?.[1].hardware.transcode).toBe("vaapi");
    expect(await pending()).toBe(false);
    expect(await profilesPending()).toBe(false);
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
      if (tries === 1) otherFile();
      return { ...res, results: [] };
    });
    await finish();
    expect(tries).toBe(2);
    expect(await pending()).toBe(false);
  });

  it("is the last word, too, when Loge restarts while it cleans up after the second try", async () => {
    await save("vaapi");
    let tries = 0;
    let cleaning = () => {};
    const cleans = new Promise<void>((r) => {
      cleaning = r;
    });
    vi.mocked(run).mockImplementation(async (_dir, _config, _log, _skip, opts) => {
      const res = { ...ok, results: [], failed: tries++ ? 0 : 1 };
      opts?.record?.(res);
      if (tries === 1) otherFile();
      else {
        cleaning();
        await new Promise(() => {});
      }
      return res;
    });
    void finish().catch(() => {});
    await cleans;
    expect(recoverInterruptedRun(new Store(dir))).toBe(true);
    expect(new Store(dir).get("panel.lastRun")).toMatchObject({ kind, failed: 1 });
    expect(new Runner(new Store(dir)).pending()).toBe(false);
    expect(new Runner(new Store(dir)).profilesPending()).toBe(false);
  });

  it.each(["the result", "anything"])("changes nothing when it fails and state.json does not take %s", async (what) => {
    await save("vaapi");
    result = { ...ok, failed: 1 };
    const over = refuse((v) => what === "anything" || "panel.lastRun" in v);
    await finish();
    expect(await pending()).toBe(true);
    over();
    expect(made.runner.last()).toMatchObject({ kind, failed: 1 });
    expect(await pending()).toBe(true);
  });
});

describe("an Apply in the panel", () => {
  it("shows its failure instead of the note, also when it did not start or was cut off", async () => {
    await save("vaapi");
    vi.mocked(run).mockRejectedValueOnce(new Error("Docker does not answer"));
    await apply();
    expect(made.runner.last()).toMatchObject({ kind: "apply", failed: 1 });
    expect(await pending()).toBe(false);
    // the profiles are not in place all the same
    expect(await profilesPending()).toBe(true);
    await save("qsv");
    expect(await pending()).toBe(true);
    const rev = new Store(dir).get("panel.rev");
    new Store(dir).set("panel.currentRun", { id: "a", kind: "apply", at: new Date().toISOString(), rev });
    expect(recoverInterruptedRun(new Store(dir))).toBe(true);
    expect(await pending()).toBe(false);
    expect(await profilesPending()).toBe(true);
  });

  it("that works leaves nothing waiting, also when state.json takes nothing", async () => {
    otherFile();
    expect(await pending()).toBe(true);
    const over = refuse(() => true);
    await apply();
    expect(await pending()).toBe(false);
    expect(await profilesPending()).toBe(false);
    over();
    // and what is saved later counts again
    await new Promise((r) => setTimeout(r, 5));
    otherFile();
    expect(await pending()).toBe(true);
    expect(await profilesPending()).toBe(true);
  });

  it("that lost its lock says nothing about it: the run that took it over does", async () => {
    await save("vaapi");
    result = { ...ok, failed: 1, results: [{ service: "loge", step: "lock", status: "failed" }] };
    during = async () => otherFile();
    await finalTest();
    expect(await pending()).toBe(true);
    expect(await profilesPending()).toBe(true);
  });
});

it("a rollback brings back what the services followed together with the settings", async () => {
  const copy = join(mkdtempSync(join(tmpdir(), "loge-copy-")), "b1");
  await backupData(dir, copy);
  await save("vaapi");
  await apply();
  await save("qsv");
  await restoreData(dir, copy);
  expect(await pending()).toBe(false);
  expect(await profilesPending()).toBe(false);
  await save("vaapi");
  expect(await pending()).toBe(true);
  // the other way round: what waited then waits again
  await backupData(dir, copy);
  await apply();
  expect(await pending()).toBe(false);
  await restoreData(dir, copy);
  expect(await pending()).toBe(true);
  expect(await profilesPending()).toBe(true);
});

describe("a final test", () => {
  it("whose own run fails leaves the note, as its failure is on Test", async () => {
    await save("vaapi");
    result = early;
    await finalTest();
    expect(made.runner.last()).toMatchObject({ kind: "test", failed: expect.any(Number) });
    expect(await pending()).toBe(true);
    // and takes nothing back that was applied
    result = ok;
    await apply();
    result = early;
    await finalTest();
    expect(await pending()).toBe(false);
  });

  it("of which only the probe fails has applied the settings", async () => {
    await req("PUT", "/api/config", {
      mode: "streaming",
      plugins: ["core", "streaming"],
      sources: { streamAddons: ["example-addon"] },
    });
    result = { ...ok, changed: 0 };
    probed = { ok: false, detail: "nothing plays" };
    await finalTest();
    expect(made.runner.last()).toMatchObject({ kind: "test", failed: 1 });
    expect(await pending()).toBe(false);
    expect(await profilesPending()).toBe(false);
    // the same from the result alone, as an older version left it
    new Store(dir).set("panel.follows", undefined);
    expect(await pending()).toBe(false);
  });
});

describe("imported settings", () => {
  /** state.json as `loge import` puts it on a new host */
  const imported = () => writeFileSync(join(dir, "state.json"), portableState(readFileSync(join(dir, "state.json"))));
  beforeEach(() => new Store(dir).set("panel.setupDone", true));

  it.each([[() => {}], [() => new Store(dir).set("panel.currentRun", { id: "x", kind: "apply", at: "t", rev: 1 })]])(
    "wait for their first Apply, also when the export was made during a run",
    async (busy) => {
      busy();
      imported();
      expect(recoverInterruptedRun(new Store(dir))).toBe(false);
      expect(await pending()).toBe(true);
      expect(await profilesPending()).toBe(true);
      // the containers alone, or a run that fails, change nothing about that
      recordCliRun(new Store(dir), ok);
      result = early;
      await finalTest();
      expect(await pending()).toBe(true);
      expect(await profilesPending()).toBe(true);
      result = ok;
      await apply();
      expect(await pending()).toBe(false);
      expect(await profilesPending()).toBe(false);
    },
  );

  it.each([
    [
      "a final test that stops at the storage",
      async () => {
        result = early;
        await finalTest();
      },
    ],
    [
      "a final test that does not start",
      async () => {
        vi.mocked(run).mockRejectedValueOnce(new Error("Docker does not answer"));
        await finalTest();
      },
    ],
    ["`loge apply --skip-wire`", async () => recordCliRun(new Store(dir), { ...early, results: [...early.results] })],
  ])("still wait after %s, and missing containers are no less missing", async (_, first) => {
    imported();
    expect(await health()).toBe(503);
    await first();
    expect(new Store(dir).get("panel.lastRun")).toMatchObject({ failed: expect.any(Number) });
    expect(await pending()).toBe(true);
    expect(await profilesPending()).toBe(true);
    expect(await health()).toBe(503);
    // once they are applied, a service that is added later may be missing until the next Apply
    result = ok;
    await apply();
    expect(await health()).toBe(503);
    await save("vaapi");
    expect(await health()).toBe(200);
  });

  it("do not let the wizard skip its Apply", async () => {
    new Store(dir).set("panel.setupDone", undefined);
    expect(await req("POST", "/api/apply/auto")).toMatchObject({ started: false });
    imported();
    expect(await req("POST", "/api/apply/auto")).toMatchObject({ started: true });
    await ended();
  });
});

it("a Loge that is being set up says nothing before its first run", async () => {
  new Store(dir).setAll({ "panel.follows": undefined, "panel.lastApply": undefined, "panel.lastRun": undefined });
  await save("vaapi");
  expect(await pending()).toBe(false);
  expect(await profilesPending()).toBe(false);
});

describe("an installation whose older version saved no such entry", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const install = (values: (rev: number) => Record<string, unknown>) => {
    const store = new Store(dir);
    store.setAll({
      "panel.setupDone": true,
      "panel.follows": undefined,
      "panel.lastApply": undefined,
      "panel.lastRun": undefined,
      ...values(store.get<number>("panel.rev") as number),
    });
  };
  const good = (rev: number) => ({ ...ok, kind: "apply", at, rev });
  const bad = (rev: number) => ({
    ...good(rev),
    kind: "test",
    failed: 1,
    results: [{ service: "loge", step: "test", status: "failed" }],
  });

  it.each([
    ["an Apply", (rev: number) => ({ "panel.lastApply": good(rev), "panel.lastRun": good(rev) })],
    ["an Apply and a failed test", (rev: number) => ({ "panel.lastApply": good(rev), "panel.lastRun": bad(rev) })],
    ["an Apply only, from an import", (rev: number) => ({ "panel.lastApply": good(rev) })],
  ])("with %s: no note, and no alarm for what is added before the next Apply", async (_, values) => {
    install(values);
    expect(await pending()).toBe(false);
    expect(await profilesPending()).toBe(false);
    expect(await health()).toBe(503);
    await save("vaapi");
    expect(await pending()).toBe(true);
    expect(await health()).toBe(200);
  });

  it.each([
    ["a failed test only", (rev: number) => ({ "panel.lastRun": bad(rev) })],
    ["no result at all", () => ({})],
  ])("with %s: no note", async (_, values) => {
    install(values);
    expect(await pending()).toBe(false);
  });
});

describe("the profiles' page", () => {
  const people = { service: "jellyfin", step: "household profiles", status: "ok" } as const;
  const test = finalTest;
  /** state.json as a version that saved no "panel.follows" left it */
  const byOlder = (values: Record<string, unknown>) =>
    new Store(dir).setAll({
      "panel.follows": undefined,
      "panel.lastApply": undefined,
      "panel.lastRun": undefined,
      ...values,
    });

  it("says that the very first Apply did not get to them", async () => {
    byOlder({});
    expect(await profilesPending()).toBe(false);
    result = early;
    await apply();
    expect(await profilesPending()).toBe(true);
    expect(await pending()).toBe(false);
    // nor do the containers alone, with `loge apply --skip-wire`
    recordCliRun(new Store(dir), ok);
    expect(await profilesPending()).toBe(true);
    result = ok;
    await apply();
    expect(await profilesPending()).toBe(false);
    // the same when it did not even start
    byOlder({});
    vi.mocked(run).mockRejectedValueOnce(new Error("Docker does not answer"));
    await apply();
    expect(await profilesPending()).toBe(true);
  });

  it("knows from the results of an older version what was applied", async () => {
    await save("vaapi");
    const rev = new Store(dir).get<number>("panel.rev") as number;
    const old = { kind: "apply", at: "2026-01-01T00:00:00.000Z", ...ok, rev: rev - 1 };
    byOlder({ "panel.lastApply": old, "panel.lastRun": old });
    expect(await pending()).toBe(true);
    expect(await profilesPending()).toBe(true);
    // its final test came after that Apply, with today's settings
    byOlder({ "panel.lastApply": old, "panel.lastRun": { ...old, kind: "test", rev } });
    expect(await pending()).toBe(false);
    expect(await profilesPending()).toBe(false);
    // or this version's does
    byOlder({ "panel.lastApply": old, "panel.lastRun": old });
    await test();
    expect(await pending()).toBe(false);
    expect(await profilesPending()).toBe(false);
    // `loge apply` did not say which settings it applied: nothing is claimed
    const { rev: _, ...cli } = { ...old, source: "cli" };
    byOlder({ "panel.lastApply": cli, "panel.lastRun": cli });
    expect(await pending()).toBe(false);
    expect(await profilesPending()).toBe(false);
  });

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
    await apply();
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

  /** A final test up to where it plays its probe title: it has given its lock back. */
  const playing = async () => {
    await req("PUT", "/api/config", {
      mode: "streaming",
      plugins: ["core", "streaming"],
      sources: { streamAddons: ["example-addon"] },
    });
    let played = () => {};
    const plays = new Promise<void>((started) => {
      probing = () => {
        started();
        return new Promise((r) => {
          played = r;
        });
      };
    });
    await req("POST", "/api/test");
    await plays;
    return () => played();
  };

  it("with --skip-wire during the final test's probe leaves what that applied", async () => {
    const played = await playing();
    expect(await cli("--skip-wire")).toBe(0);
    expect(await pending()).toBe(false);
    played();
    await ended();
    expect(await pending()).toBe(false);
    expect(await profilesPending()).toBe(false);
  });

  it("that ends just before the final test saves its result has the last word", async () => {
    await save("vaapi");
    const real = Store.prototype.setAll;
    let came = 0;
    vi.spyOn(Store.prototype, "setAll").mockImplementation(function (this: Store, values) {
      if ((values["panel.lastRun"] as RunSummary | undefined)?.kind === "test" && !came++) otherFile();
      real.call(this, values);
    });
    await finalTest();
    expect(came).toBe(1);
    expect(made.runner.last()).toMatchObject({ kind: "test" });
    expect(await pending()).toBe(true);
    expect(await profilesPending()).toBe(true);
  });

  it("that ends while the final test plays its probe title has the last word", async () => {
    const other = join(mkdtempSync(join(tmpdir(), "loge-other-")), "loge.yaml");
    writeFileSync(
      other,
      "version: 1\nadmin: { user: admin, passwordFile: /data/secrets/admin.pass }\nstorage: { media: /srv/m, downloads: /srv/m/dl }\n",
    );
    const played = await playing();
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
    await finalTest();
    const store = new Store(dir);
    const rev = store.get("panel.rev");
    store.set("panel.currentRun", { id: "t", kind: "test", at: new Date(Date.now() - 60_000).toISOString(), rev });
    otherFile();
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
