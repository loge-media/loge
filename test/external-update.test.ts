// Loge's image changed outside the panel (#4): the services follow once, after a copy, and never to an older release.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { versions } from "../src/catalog.ts";
import type { Docker } from "../src/docker.ts";
import type { run as Run } from "../src/engine.ts";
import { noticeNewImage } from "../src/external-update.ts";
import { recordRelease } from "../src/installed.ts";
import { acquireRunLock } from "../src/lock.ts";
import { Runner } from "../src/panel/runner.ts";
import { finishUpdate } from "../src/panel/server.ts";
import { Store } from "../src/secrets.ts";
import { history, readPlan, rollbackTarget, settlePlan, updateSnapshot, writePlan } from "../src/update.ts";
import { backupData, checkCopy } from "../src/update-copy.ts";

let runs = 0;
let outcome = { failed: 0 };
vi.mock("../src/engine.ts", async (original) => ({
  ...(await original<typeof import("../src/engine.ts")>()),
  run: (async () => {
    runs++;
    return { results: [], changed: 1, seconds: 0, ...outcome };
  }) as typeof Run,
}));

const ME = versions.loge;
let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loge-external-"));
  store = new Store(dir);
  runs = 0;
  outcome = { failed: 0 };
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** An install that is set up and was last run by this release. */
const installed = (release?: string) => {
  writeFileSync(
    join(dir, "loge.yaml"),
    "version: 1\nadmin: { user: admin, passwordFile: /data/secrets/admin.pass }\nstorage: { media: /srv/m, downloads: /srv/m/dl }\n",
  );
  store.setAll({ "panel.setupDone": true, "loge.release": release });
};
/** What src/panel/server.ts does with it at every start. */
const start = async () => {
  await noticeNewImage(dir, store);
  recordRelease(store);
};
const DATA = "loge-radarr-config";
const saved: string[] = [];
const docker = {
  listContainers: async () => [{ Labels: { "loge.service": "radarr" }, Image: "r:1" }],
  call: async () => ({ Volumes: [], Containers: [] }),
  hasImage: async () => true,
  hasVolume: async () => true,
  stop: async () => {},
  runOnce: async (_i: string, cmd: string[], binds: string[]) => {
    const file = /\/b\/(\S+)/.exec(cmd[2] ?? "")?.[1] ?? "";
    saved.push(binds[0] ?? "");
    writeFileSync(join(dir, file), "data");
    return { code: 0, output: "" };
  },
} as unknown as Docker;
const follow = async () => {
  const runner = new Runner(store);
  await finishUpdate(dir, docker, runner, 1);
  await vi.waitFor(() => expect(runner.running).toBe(false));
};
/** What an Apply does before a service gets another image. */
const beforeNewImage = async () => {
  const hook = await updateSnapshot(
    docker,
    dir,
    () => {},
    async () => ({ dataSource: "loge-data" }),
  );
  await hook?.({ id: "radarr", plugin: "core", spec: { image: "r:2", mounts: [`${DATA}:/config`] } }, "radarr");
};
const copies = () => readdirSync(join(dir, "update"), { withFileTypes: true }).filter((e) => e.isDirectory());
const copyOf = () => join(dir, "update", readPlan(dir)?.backup ?? "");

describe("a newer release than the one before", () => {
  it("copies the settings, brings the services along once, and offers no roll-back", async () => {
    installed("0.0.1");
    await start();
    expect(readPlan(dir)).toMatchObject({ from: "0.0.1", to: ME, status: "applying", external: true });
    await checkCopy(copyOf());
    // the copy is from before the new release wrote anything
    expect(JSON.parse(readFileSync(join(copyOf(), "data/state.json"), "utf8"))["loge.release"]).toBe("0.0.1");
    saved.length = 0;
    await beforeNewImage();
    expect(saved).toEqual([`${DATA}:/v:ro`]);
    await follow();
    expect(runs).toBe(1);
    expect(history(dir)[0]).toMatchObject({ from: "0.0.1", to: ME, status: "done", external: true });
    expect(rollbackTarget(dir)).toBeUndefined();
    await start();
    await follow();
    expect(runs).toBe(1);
  });

  it("a failed Apply is not tried again at the next start, and a later good one settles it", async () => {
    installed("0.0.1");
    await start();
    outcome = { failed: 2 };
    await follow();
    expect(runs).toBe(3);
    expect(readPlan(dir)).toMatchObject({ status: "failed", swapped: true });
    await start();
    await follow();
    expect(runs).toBe(3);
    saved.length = 0;
    await beforeNewImage(); // "Apply again" still copies first
    expect(saved).toHaveLength(1);
    settlePlan(dir, { changed: 1, failed: 0 });
    expect(readPlan(dir)?.status).toBe("done");
  });

  it("goes on after a restart in the middle, but not for ever", async () => {
    installed("0.0.1");
    for (let i = 0; i < 3; i++) {
      await start();
      expect(readPlan(dir)?.status).toBe("applying");
    }
    expect(copies()).toHaveLength(1);
    await start();
    expect(readPlan(dir)).toMatchObject({ status: "failed", swapped: true });
    expect(readPlan(dir)?.detail).toContain("restarted 3 times");
    await follow();
    expect(runs).toBe(0);
  });

  it("a copy that could not be made at the start is made before the first service changes", async () => {
    installed("0.0.1");
    const lock = acquireRunLock(dir, "cli apply");
    await start();
    lock.release();
    expect(existsSync(copyOf())).toBe(false);
    await beforeNewImage();
    expect(Object.keys((await checkCopy(copyOf())).volumes)).toEqual([DATA]);
  });

  it("does nothing to the services when the copies would not fit", async () => {
    installed("0.0.1");
    await start();
    const size = 2 ** 60;
    const full = {
      ...docker,
      call: async () => ({
        Volumes: [{ Name: DATA, UsageData: { Size: size } }],
        Containers: [{ Image: "r:1", Labels: { "loge.service": "radarr" }, Mounts: [{ Type: "volume", Name: DATA }] }],
      }),
    } as unknown as Docker;
    const runner = new Runner(store);
    await finishUpdate(dir, full, runner, 1);
    await vi.waitFor(() => expect(runner.running).toBe(false));
    expect(runs).toBe(0);
    expect(readPlan(dir)).toMatchObject({ status: "failed", detail: expect.stringContaining("Free some space") });
  });

  it("takes over from an update that had not finished", async () => {
    installed("0.0.2");
    writePlan(dir, {
      ...{ kind: "update", from: "0.0.1", to: "0.0.2", fromImage: "a", toImage: "b", container: "loge" },
      ...{ backup: "b1", status: "applying", swapped: true, log: [], at: "t" },
    } as Parameters<typeof writePlan>[1]);
    await start();
    expect(history(dir)[0]).toMatchObject({ to: "0.0.2", status: "failed" });
    expect(readPlan(dir)).toMatchObject({ from: "0.0.2", to: ME, status: "applying" });
  });
});

it("an older release than the one before leaves the services alone, and says which one to return to", async () => {
  installed("0.0.1");
  await start();
  await follow();
  store.set("loge.release", "99.0.0");
  await start();
  expect(readPlan(dir)).toMatchObject({ from: "99.0.0", to: ME, status: "failed" });
  expect(readPlan(dir)?.detail).toContain("to 99.0.0 or newer");
  expect(readPlan(dir)?.swapped).toBeUndefined(); // no "Apply again" on the page
  expect(copies()).toHaveLength(2); // what was there before the newer one stays
  const [first] = copies();
  await follow();
  expect(runs).toBe(1);
  expect(rollbackTarget(dir)).toBeUndefined();
  saved.length = 0;
  await beforeNewImage(); // pressed nevertheless
  expect(saved).toHaveLength(1);
  // the newer release is back: older copies go once the services run, not before
  store.set("loge.release", "0.0.2");
  await start();
  expect(copies().map((c) => c.name)).toContain(first?.name);
  outcome = { failed: 1 };
  await follow();
  expect(copies()).toHaveLength(3);
  store.set("loge.release", "0.0.3");
  outcome = { failed: 0 };
  await start();
  await follow();
  expect(copies().map((c) => c.name)).toEqual([readPlan(dir)?.backup]);
});

describe("nothing happens", () => {
  const quiet = async () => {
    await start();
    expect(readPlan(dir)).toBeUndefined();
    expect(store.get("loge.release")).toBe(ME);
    await follow();
    expect(runs).toBe(0);
  };
  it("at the first start", () => quiet());
  it("with the same release", () => {
    installed(ME);
    return quiet();
  });
  it("before the setup is finished", () => {
    installed("0.0.1");
    store.set("panel.setupDone", undefined);
    return quiet();
  });

  it("while a rollback that was cut short waits for its own release", async () => {
    installed("0.0.1");
    await backupData(dir, join(dir, "update/now"));
    const plan = {
      ...{ kind: "rollback", from: "0.0.1", to: "0.0.0", fromImage: "a", toImage: "b", container: "loge" },
      ...{ backup: "b1", status: "failed", log: [], at: "t", done: "t" },
    } as Parameters<typeof writePlan>[1];
    writePlan(dir, plan);
    await start();
    await follow();
    expect(runs).toBe(0);
    expect(readPlan(dir)).toEqual(plan);
    expect(copies().map((c) => c.name)).toEqual(["now"]);
  });

  it("to the panel's own update", async () => {
    installed("0.0.1");
    const plan = {
      ...{ kind: "update", from: "0.0.1", to: ME, fromImage: "a", toImage: "b", container: "loge" },
      ...{ backup: "b1", status: "swapping", log: [], at: "t" },
    } as Parameters<typeof writePlan>[1];
    for (const status of ["swapping", "applying"] as const) {
      writePlan(dir, { ...plan, status });
      await start();
      expect(readPlan(dir)).toEqual({ ...plan, status });
    }
  });
});
