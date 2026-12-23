// The swap to another release and what happens when a part of it fails: the copies, the run lock, a helper that dies.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { versions } from "../src/catalog.ts";
import type { Docker } from "../src/docker.ts";
import { acquireRunLock, LockedError, lockHolder } from "../src/lock.ts";
import {
  backupData,
  finishPlan,
  history,
  type Plan,
  pendingPlan,
  readPlan,
  recoverRollback,
  restoreData,
  rollbackTarget,
  snapshotter,
  startSwap,
  swap,
  swapping,
  updateSnapshot,
  writePlan,
} from "../src/update.ts";

vi.mock("../src/releases.ts", async (original) => ({
  ...(await original<typeof import("../src/releases.ts")>()),
  self: async () => ({
    name: "loge",
    image: "r/loge:latest",
    imageId: "sha256:me",
    dataSource: "loge-data",
    raw: { Config: { Env: [] }, HostConfig: {} },
  }),
}));

const ME = versions.loge;
const NEWER = "99.0.0";
const BACKUP = "b1";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loge-swap-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const planOf = (over: Partial<Plan> = {}): Plan => ({
  kind: "update",
  from: ME,
  to: NEWER,
  fromImage: `r/loge:${ME}`,
  toImage: `r/loge:${NEWER}`,
  container: "loge",
  backup: BACKUP,
  status: "swapping",
  log: [],
  at: new Date().toISOString(),
  ...over,
});
const put = (path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const get = (path: string) => readFileSync(join(dir, path), "utf8");
const has = (path: string) => existsSync(join(dir, path));
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
};
const running = { State: { Running: true, Status: "running" } };

/** Docker with the controller "loge" and one service using a volume; every action is recorded. */
function world(opts: { run?: (cmd: string) => { code: number; output: string }; port?: number } = {}) {
  const calls: string[] = [];
  const names = new Map([["loge", "old"]]);
  const controller = () => ({
    Id: "old",
    Image: "sha256:me",
    RestartCount: 0,
    Config: { Env: [] },
    HostConfig: {},
    Mounts: [{ Type: "volume", Name: "loge-data", Destination: dir }],
    ...running,
  });
  const docker = {
    call: async (method: string, path: string) => {
      if (path.startsWith("/images/")) return { Config: {} };
      if (path.startsWith("/containers/json")) return [{ Id: "radarr", State: "running" }];
      if (path.startsWith("/containers/create")) {
        const name = path.split("name=")[1] ?? "";
        calls.push(`create ${name}`);
        names.set(name, "new");
        return { Id: "new" };
      }
      if (method === "GET") return controller();
      throw new Error(`${method} ${path}`);
    },
    inspect: async (n: string) => (names.has(n) ? controller() : undefined) as unknown,
    stop: async (id: string) => void calls.push(`stop ${id}`),
    start: async (id: string) => void calls.push(`start ${id}`),
    remove: async (id: string) => void calls.push(`remove ${id}`),
    rename: async (id: string, n: string) => void calls.push(`rename ${id} ${n}`),
    tag: async () => {},
    logs: async () => "boom",
    hasImage: async () => true,
    runOnce: async (_i: string, cmd: string[]) => {
      calls.push(`run ${cmd.join(" ")}`);
      return opts.run?.(cmd.join(" ")) ?? { code: 0, output: "" };
    },
  };
  return { docker: docker as unknown as Docker, raw: docker, calls };
}
const FAST = { startMs: 0, lockMs: 50 };

describe("copies of a service's volumes (#39)", () => {
  const svc = (...vols: string[]) => ({
    id: "radarr",
    plugin: "core",
    spec: { image: "r:2", mounts: vols.map((v, i) => `${v}:/m${i}`) },
  });
  const vols = join("update", BACKUP, "volumes");
  /** `tar` that writes something, then ends with this code */
  const tar =
    (code: (n: number) => number, n = 0) =>
    (cmd: string) => {
      const f = /\/b\/(\S+)/.exec(cmd)?.[1] ?? "";
      writeFileSync(join(dir, f), "half");
      return { code: code(n++), output: "no space left" };
    };

  it("a failed copy starts the service again and leaves nothing that looks like a copy", async () => {
    const w = world({ run: tar((n) => (n === 0 ? 0 : 1)) });
    const snap = snapshotter(w.docker, "loge-data", dir, BACKUP, () => {});
    await expect(snap(svc("loge-a", "loge-b"), "cid")).rejects.toThrow("copy loge-b: no space left");
    expect(w.calls[0]).toBe("stop cid");
    expect(w.calls.at(-1)).toBe("start cid");
    expect(readdirSync(join(dir, vols))).toEqual([]);
  });

  it("does not stop the service when the helper image cannot be pulled", async () => {
    const w = world();
    Object.assign(w.raw, {
      hasImage: async () => false,
      pull: async () => {
        throw new Error("registry down");
      },
    });
    await expect(snapshotter(w.docker, "loge-data", dir, BACKUP, () => {})(svc("loge-a"), "cid")).rejects.toThrow();
    expect(w.calls).toEqual([]);
  });

  it("copies once: a second run keeps the data from before the update", async () => {
    const w = world({ run: tar(() => 0) });
    const snap = snapshotter(w.docker, "loge-data", dir, BACKUP, () => {});
    await snap(svc("loge-a"), "cid");
    expect(readdirSync(join(dir, vols))).toEqual(["loge-a.tar"]);
    const n = w.calls.length;
    await snap(svc("loge-a"), "cid");
    expect(w.calls).toHaveLength(n);
  });

  it("every Apply copies while there is a way back, and none without one", async () => {
    const w = world();
    const snap = () => updateSnapshot(w.docker, dir, () => {});
    expect(await snap()).toBeUndefined(); // never updated
    put(`update/${BACKUP}/data/loge.yaml`, "x");
    const plan = planOf({ from: "0.0.1", to: ME, status: "applying" });
    writePlan(dir, plan);
    expect(await snap()).toBeTypeOf("function"); // `loge apply` before the panel's own run
    finishPlan(dir, plan, "done");
    expect(await snap()).toBeTypeOf("function");
    expect(
      await updateSnapshot(
        w.docker,
        dir,
        () => {},
        async () => undefined,
      ),
    ).toBeUndefined();
    rmSync(join(dir, "update", BACKUP), { recursive: true });
    expect(await snap()).toBeUndefined(); // backup gone
    put(`update/${BACKUP}/data/loge.yaml`, "x");
    finishPlan(dir, planOf({ kind: "rollback", from: NEWER, to: ME }), "done");
    expect(await snap()).toBeUndefined(); // rolled back
  });

  it("an update whose Apply failed after the swap can still be rolled back", () => {
    put(`update/${BACKUP}/data/loge.yaml`, "x");
    finishPlan(dir, planOf({ from: "0.0.1", to: ME, swapped: true }), "failed", "loge.yaml: bad");
    expect(rollbackTarget(dir)).toMatchObject({ version: "0.0.1", backup: BACKUP });
  });
});

describe("one thing at a time during a swap (#48)", () => {
  it("holds the run lock from before the pull, and frees it when the pull fails", async () => {
    const w = world();
    let fail = (_: Error) => {};
    Object.assign(w.raw, {
      hasImage: async () => false,
      pull: () =>
        new Promise((_r, no) => {
          fail = no;
        }),
    });
    const going = startSwap(w.docker, dir, "update", { version: NEWER, image: "r/loge:99.0.0" }, () => {}, 5);
    const ended = expect(going).rejects.toThrow("registry down");
    await until(() => !!lockHolder(dir));
    expect(swapping()).toBe(true);
    expect(() => acquireRunLock(dir, "cli apply")).toThrow(LockedError);
    await expect(startSwap(w.docker, dir, "update", { version: NEWER, image: "x" })).rejects.toThrow("in progress");
    await new Promise((r) => setTimeout(r, 20));
    fail(new Error("registry down"));
    await ended;
    expect(swapping()).toBe(false);
    expect(lockHolder(dir)).toBeUndefined();
    expect(readPlan(dir)).toBeUndefined();
  });

  it("does not start while another run holds the lock", async () => {
    const lock = acquireRunLock(dir, "cli apply");
    await expect(startSwap(world().docker, dir, "update", { version: NEWER, image: "x" })).rejects.toThrow("cli apply");
    expect(swapping()).toBe(false);
    lock.release();
  });

  it("a helper that cannot start closes the plan and frees the lock", async () => {
    const w = world();
    w.raw.start = async () => {
      throw new Error("no such network");
    };
    const go = startSwap(w.docker, dir, "update", { version: NEWER, image: "x" }, () => {}, 5);
    await expect(go).rejects.toThrow("no such network");
    expect(w.calls).toContain("remove new");
    expect(readPlan(dir)).toMatchObject({ status: "failed" });
    expect(lockHolder(dir)).toBeUndefined();
  });

  it("a helper killed before it stopped the controller frees the lock", async () => {
    const w = world();
    let alive = true;
    w.raw.inspect = async (n: string) => (n === "loge-updater" && w.calls.length && alive ? running : undefined);
    await startSwap(w.docker, dir, "update", { version: NEWER, image: "x" }, () => {}, 5);
    await new Promise((r) => setTimeout(r, 30));
    expect(lockHolder(dir)?.owner).toBe("panel update");
    alive = false;
    await until(() => !swapping());
    expect(readPlan(dir)).toMatchObject({ status: "failed" });
    expect(lockHolder(dir)).toBeUndefined();
  });

  it("the copy leaves locks and half-written files out, and a restore leaves them alone", () => {
    put("loge.yaml", "old");
    put("secrets/a", "1");
    put("run.lock", "mine");
    put("state.json.lock", "x");
    put("state.json.12.ab.tmp", "x");
    put("backup/export.gz", "keep");
    const to = join(dir, "update", BACKUP);
    backupData(dir, to);
    expect(readdirSync(join(to, "data")).sort()).toEqual(["loge.yaml", "secrets"]);
    put("loge.yaml", "new");
    put("later", "x");
    restoreData(dir, to);
    expect(get("loge.yaml")).toBe("old");
    expect(get("secrets/a")).toBe("1");
    expect(has("later")).toBe(false);
    expect(get("run.lock")).toBe("mine");
    expect(get("backup/export.gz")).toBe("keep");
    expect(readdirSync(join(dir, "update"))).toEqual([BACKUP]);
  });
});

describe("the helper's swap", () => {
  let panel: Server | undefined;
  afterEach(() => void panel?.close());
  /** The new controller's panel; the container name resolves to this computer. */
  const answer = async (w: ReturnType<typeof world>, version: string, seen: () => void) => {
    panel = createServer((_q, res) => {
      seen();
      res.end(JSON.stringify({ version }));
    });
    await new Promise<void>((r) => panel?.listen(0, "127.0.0.1", r));
    const port = (panel.address() as AddressInfo).port;
    const call = w.raw.call;
    w.raw.call = async (m: string, p: string) => {
      const x = await call(m, p);
      if (p === "/containers/localhost/json") Object.assign(x, { Config: { Env: [`LOGE_PORT=${port}`] } });
      return x;
    };
  };

  it("update: copies, keeps the lock until the new panel answers, frees it before `applying`", async () => {
    const w = world();
    put("loge.yaml", "mine");
    // left by the controller the helper stops
    acquireRunLock(dir, "panel update");
    writePlan(dir, planOf({ container: "localhost" }));
    const holders: (string | undefined)[] = [];
    await answer(w, NEWER, () => holders.push(lockHolder(dir)?.owner));
    expect(await swap(w.docker, dir, 5000, FAST)).toBe(0);
    expect(holders).toEqual(["update helper"]);
    expect(lockHolder(dir)).toBeUndefined();
    expect(readPlan(dir)).toMatchObject({ status: "applying", swapped: true });
    expect(get(`update/${BACKUP}/data/loge.yaml`)).toBe("mine");
    expect(w.calls.at(-1)).toBe("remove old");
  });

  it("update: a new release that does not start gives way to the old one with its settings", async () => {
    const w = world();
    put("loge.yaml", "mine");
    writePlan(dir, planOf());
    w.raw.start = async (id: string) => {
      w.calls.push(`start ${id}`);
      if (id === "new") {
        put("loge.yaml", "migrated");
        throw new Error("exec format error");
      }
    };
    expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
    expect(get("loge.yaml")).toBe("mine");
    expect(w.calls.slice(-3)).toEqual(["remove new", "rename old loge", "start old"]);
    expect(history(dir)[0]?.detail).toContain("exec format error");
    expect(has(`update/${BACKUP}`)).toBe(false);
    expect(lockHolder(dir)).toBeUndefined();
  });

  it("starts the old controller when another run holds the lock", async () => {
    const w = world();
    writePlan(dir, planOf());
    const lock = acquireRunLock(dir, "cli apply");
    expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
    expect(w.calls).toEqual(["stop old", "start old"]);
    expect(lockHolder(dir)?.owner).toBe("cli apply");
    lock.release();
  });

  const rollback = () => {
    put("loge.yaml", "new release");
    put(`update/${BACKUP}/data/loge.yaml`, "old release");
    put(`update/${BACKUP}/volumes/loge-radarr-config.tar`, "tar");
    writePlan(dir, planOf({ kind: "rollback", from: ME, to: "0.0.1" }));
  };

  it("rollback: an unreadable copy is found before anything is emptied", async () => {
    const w = world({
      run: (c) => ({ code: /cat .*loge-radarr-config\.tar \| tar -tf -/.test(c) ? 1 : 0, output: "short read" }),
    });
    rollback();
    expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
    expect(w.calls.some((c) => c.includes("rm -rf"))).toBe(false);
    expect(w.calls).not.toContain("stop radarr");
    expect(get("loge.yaml")).toBe("new release");
    expect(has(`update/${BACKUP}/volumes/loge-radarr-config.tar`)).toBe(true);
    expect(has("update/now")).toBe(false);
  });

  it("rollback: a volume that could not be restored keeps its service stopped and says so", async () => {
    const w = world({ run: (c) => ({ code: c.includes("rm -rf") ? 1 : 0, output: "disk full" }) });
    rollback();
    expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
    expect(get("loge.yaml")).toBe("new release");
    expect(w.calls).toContain("stop radarr");
    expect(w.calls).not.toContain("start radarr");
    expect(history(dir)[0]?.detail).toContain("loge-radarr-config is incomplete");
  });
});

describe("a helper that died (#52)", () => {
  const gone = (over: Record<string, unknown> = {}) => {
    const w = world();
    w.raw.inspect = async (n: string) => over[n];
    return w;
  };
  const forMe = (over: Partial<Plan> = {}) => planOf({ from: "0.0.1", to: ME, ...over });

  it("the new controller takes over, frees the dead lock and removes the stopped old one", async () => {
    const w = gone({ "loge-previous": { Id: "prev", State: { Running: false } } });
    acquireRunLock(dir, "update helper");
    writePlan(dir, forMe());
    expect(await pendingPlan(w.docker, dir, 5)).toMatchObject({ status: "applying", swapped: true });
    expect(readPlan(dir)?.log.at(-1)).toContain("the update helper stopped early");
    expect(w.calls).toEqual(["remove prev"]);
    expect(lockHolder(dir)).toBeUndefined();
  });

  it("leaves a running previous controller alone, and does not fail when the removal does", async () => {
    const w = gone({ "loge-previous": { Id: "prev", ...running } });
    writePlan(dir, forMe());
    expect((await pendingPlan(w.docker, dir, 5))?.status).toBe("applying");
    expect(w.calls).toEqual([]);
    const x = gone({ "loge-previous": { Id: "prev", State: { Running: false } } });
    x.raw.remove = async () => {
      throw new Error("busy");
    };
    writePlan(dir, forMe());
    expect((await pendingPlan(x.docker, dir, 5))?.status).toBe("applying");
  });

  it("waits while the helper runs or Docker does not answer", async () => {
    for (const look of [
      async () => running,
      async () => {
        throw new Error("timeout");
      },
    ]) {
      const w = gone();
      w.raw.inspect = look;
      writePlan(dir, forMe());
      let done = false;
      const p = pendingPlan(w.docker, dir, 5).finally(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(done).toBe(false);
      writePlan(dir, forMe({ status: "applying" })); // the helper's go
      expect((await p)?.log).toEqual([]);
    }
  });

  it("the old controller closes the plan", async () => {
    acquireRunLock(dir, "update helper");
    writePlan(dir, planOf());
    expect(await pendingPlan(gone().docker, dir, 5)).toBeUndefined();
    expect(readPlan(dir)).toMatchObject({ status: "failed", detail: expect.stringContaining("kept running") });
    expect(lockHolder(dir)).toBeUndefined();
  });

  it("another release than the planned one closes a plan that waits for its Apply", async () => {
    writePlan(dir, planOf({ status: "applying" }));
    expect(await pendingPlan(gone().docker, dir, 5)).toBeUndefined();
    expect(readPlan(dir)?.detail).toBe(
      `Loge ${ME} runs instead of ${NEWER}; press Apply to bring the services to this release`,
    );
  });

  it("a rollback cut short gives this release its settings back, once the helper is gone", async () => {
    put("loge.yaml", "older release");
    put("update/now/data/loge.yaml", "this release");
    writePlan(dir, planOf({ kind: "rollback", to: "0.0.1", log: ["12:00:00 restore volume loge-radarr-config"] }));
    const w = gone({ "loge-updater": running });
    expect(await recoverRollback(w.docker, dir)).toBe(false);
    expect(await recoverRollback(gone().docker, dir)).toBe(true);
    expect(get("loge.yaml")).toBe("this release");
    expect(has("update/now")).toBe(false);
    await pendingPlan(gone().docker, dir, 5);
    expect(readPlan(dir)?.detail).toContain("roll back again");
  });
});
