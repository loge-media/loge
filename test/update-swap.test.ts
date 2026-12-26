// The swap to another release and what happens when a part of it fails: the copies, the run lock, a helper that dies.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { versions } from "../src/catalog.ts";
import type { Docker } from "../src/docker.ts";
import { acquireRunLock, LockedError, lockHolder } from "../src/lock.ts";
import {
  applyProblem,
  type Compose,
  finishPlan,
  history,
  type Plan,
  pendingPlan,
  readPlan,
  recoverSwap,
  rollbackTarget,
  settlePlan,
  snapshotter,
  startSwap,
  swap,
  swapping,
  updateSnapshot,
  writePlan,
} from "../src/update.ts";
import { backupData, checkCopy, restoreData } from "../src/update-copy.ts";

let compose: Compose | undefined;
vi.mock("../src/releases.ts", async (original) => ({
  ...(await original<typeof import("../src/releases.ts")>()),
  self: async () => ({
    name: "loge",
    image: "r/loge:latest",
    imageId: "sha256:me",
    dataSource: "loge-data",
    compose,
    raw: { Config: { Env: [] }, HostConfig: {}, Mounts: [{ Type: "volume", Name: "loge-data", Destination: dir }] },
  }),
}));

const ME = versions.loge;
const NEWER = "99.0.0";
const BACKUP = "b1";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loge-swap-"));
  compose = undefined;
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

const RADARR = "loge-radarr-config";
const JELLYFIN = "loge-jellyfin-config";
/** Docker with the controller "loge" and services on volumes whose content is a text; every action is recorded. */
function world(opts: { tar?: (cmd: string, vol: string) => string | undefined; vols?: Record<string, string> } = {}) {
  const calls: string[] = [];
  const vols = new Map(Object.entries(opts.vols ?? {}));
  const names = new Map([["loge", "old"]]);
  /** what each created container was told to mount */
  const binds = new Map<string, string[] | null | undefined>();
  const up = new Set(["old", "radarr", "jellyfin"]);
  const leftovers = new Set<string>();
  const userOf = (v: string) => (v === RADARR ? "radarr" : v === JELLYFIN ? "jellyfin" : undefined);
  const controller = (id = "old") => ({
    Id: id,
    Image: "sha256:me",
    RestartCount: 0,
    Config: { Env: [] },
    HostConfig: {},
    Mounts: [{ Type: "volume", Name: "loge-data", Destination: dir }],
    ...running,
  });
  const docker = {
    call: async (method: string, path: string, body?: unknown) => {
      if (path === "/system/df") return { Volumes: [], Containers: [] };
      if (path.startsWith("/images/")) return { Config: {} };
      if (path.startsWith("/containers/json")) {
        const v = /"volume":\["([^"]+)"/.exec(decodeURIComponent(path))?.[1] ?? "";
        const u = userOf(v);
        return [
          ...(u ? [{ Id: u, State: up.has(u) ? "running" : "exited", Labels: {} }] : []),
          ...[...leftovers].map((Id) => ({ Id, State: "running", Labels: { "loge.helper": "true" } })),
        ];
      }
      if (path.startsWith("/containers/create")) {
        const name = path.split("name=")[1] ?? "";
        calls.push(`create ${name}`);
        binds.set(name, (body as { HostConfig: { Binds?: string[] | null } } | undefined)?.HostConfig.Binds);
        names.set(name, "new");
        return { Id: "new" };
      }
      if (method === "GET") return controller();
      throw new Error(`${method} ${path}`);
    },
    inspect: async (n: string) => (names.has(n) ? controller() : undefined) as unknown,
    stop: async (id: string) => {
      up.delete(id);
      calls.push(`stop ${id}`);
    },
    start: async (id: string) => {
      up.add(id);
      calls.push(`start ${id}`);
    },
    remove: async (id: string) => {
      leftovers.delete(id);
      calls.push(`remove ${id}`);
    },
    rename: async (id: string, n: string) => void calls.push(`rename ${id} ${n}`),
    tag: async () => {},
    hasVolume: async (v: string) => vols.has(v),
    logs: async () => "boom",
    hasImage: async () => true,
    /** `tar` on the texts; a command that `opts.tar` fails leaves a half volume behind, like the real one */
    runOnce: async (_i: string, cmd: string[], binds: string[]) => {
      const line = cmd[2] ?? "";
      if (line.includes("ls -A")) {
        const v = binds[0]?.split(":")[0] ?? "";
        if (!vols.has(v)) throw new Error(`looking created ${v}`);
        const failed = opts.tar?.(line, v);
        return { code: failed ? 1 : 0, output: failed ?? `entries:${vols.get(v) ? "app.db" : ""}\n` };
      }
      const vol = binds.find((b) => b.includes(":/v"))?.split(":")[0] ?? "";
      const file = join(dir, /\/b\/(\S+)/.exec(line)?.[1] ?? "");
      const fails = opts.tar?.(line, vol);
      const save = line.startsWith("tar -cf");
      calls.push(`${save ? "save" : "restore"} ${vol}`);
      if (save) writeFileSync(file, fails ? "half" : (vols.get(vol) ?? ""));
      else vols.set(vol, fails ? "half" : readFileSync(file, "utf8"));
      return { code: fails ? 1 : 0, output: fails ?? "" };
    },
  };
  return { docker: docker as unknown as Docker, raw: docker, calls, vols, up, leftovers, binds };
}
const FAST = { startMs: 0, lockMs: 50 };
const at = (copy: string) => join(dir, "update", copy);
const svc = (...vols: string[]) => ({
  id: "radarr",
  plugin: "core",
  spec: { image: "r:2", mounts: vols.map((v, i) => `${v}:/m${i}`) },
});
const OLD = { [RADARR]: "radarr 1", [JELLYFIN]: "jellyfin 1" };
const NEW = { [RADARR]: "radarr 2", [JELLYFIN]: "jellyfin 2" };

/** After an update to this release: its backup with both volumes, newer settings and newer data in place. */
async function updated(opts: Parameters<typeof world>[0] = {}) {
  put("loge.yaml", "old settings");
  await backupData(dir, at(BACKUP));
  const before = world({ vols: OLD });
  await snapshotter(before.docker, "loge-data", dir, BACKUP, () => {})(svc(RADARR, JELLYFIN), "radarr");
  put("loge.yaml", "new settings");
  finishPlan(dir, planOf({ from: "0.0.1", to: ME, swapped: true }), "done");
  return world({ vols: NEW, ...opts });
}
const rollback = (over: Partial<Plan> = {}) =>
  writePlan(dir, planOf({ kind: "rollback", from: ME, to: "0.0.1", ...over }));
const asBefore = (w: ReturnType<typeof world>) => {
  expect(get("loge.yaml")).toBe("new settings");
  expect(Object.fromEntries(w.vols)).toEqual(NEW);
};

describe("a copy and its manifest", () => {
  it("keeps content, modes and links, and leaves locks and half-written files alone", async () => {
    put("loge.yaml", "old");
    put("secrets/a", "1");
    chmodSync(join(dir, "secrets"), 0o700);
    chmodSync(join(dir, "secrets/a"), 0o600);
    symlinkSync("a", join(dir, "secrets/link"));
    for (const f of ["run.lock", "state.json.12.ab.tmp"]) put(f, "mine");
    put("state.json.lock", ""); // a real one: the restore takes it (src/secrets.ts), so it must be a lock
    put("backup/export.gz", "keep");
    await backupData(dir, at(BACKUP));
    expect(readdirSync(join(at(BACKUP), "data")).sort()).toEqual(["loge.yaml", "secrets"]);
    put("loge.yaml", "new");
    put("later", "x");
    await restoreData(dir, at(BACKUP));
    expect(get("loge.yaml")).toBe("old");
    expect(get("secrets/link")).toBe("1");
    expect(statSync(join(dir, "secrets")).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "secrets/a")).mode & 0o777).toBe(0o600);
    expect(has("later")).toBe(false);
    expect(get("run.lock")).toBe("mine");
    expect(get("state.json.12.ab.tmp")).toBe("mine");
    expect(has("state.json.lock")).toBe(true);
    expect(get("backup/export.gz")).toBe("keep");
    expect(readdirSync(join(dir, "update"))).toEqual([BACKUP]);
  });

  it("an emptied or damaged copy of the settings replaces nothing", async () => {
    put("loge.yaml", "old");
    await backupData(dir, at(BACKUP));
    put("loge.yaml", "new");
    put(`update/${BACKUP}/data/loge.yaml`, "odd");
    await expect(restoreData(dir, at(BACKUP))).rejects.toThrow("damaged: loge.yaml is not what was saved");
    rmSync(join(at(BACKUP), "data", "loge.yaml"));
    await expect(restoreData(dir, at(BACKUP))).rejects.toThrow("loge.yaml is missing");
    expect(get("loge.yaml")).toBe("new");
  });

  it("the heartbeat goes on while a large file is copied", async () => {
    put("panel.db", "x".repeat(64 * 2 ** 20));
    let beats = 0;
    const t = setInterval(() => beats++, 2);
    await backupData(dir, at(BACKUP));
    clearInterval(t);
    expect(beats).toBeGreaterThan(5);
  });
});

describe("copies of a service's volumes (#39)", () => {
  const files = () => readdirSync(join(at(BACKUP), "volumes")).sort();
  const start = async (opts: Parameters<typeof world>[0] = {}) => {
    put("loge.yaml", "x");
    await backupData(dir, at(BACKUP));
    const w = world({ vols: OLD, ...opts });
    return { w, snap: snapshotter(w.docker, "loge-data", dir, BACKUP, () => {}) };
  };

  it("a failed copy starts the service again and leaves nothing that counts as a copy", async () => {
    const { w, snap } = await start({ tar: (_c, v) => (v === JELLYFIN ? "no space left" : undefined) });
    await expect(snap(svc(RADARR, JELLYFIN), "radarr")).rejects.toThrow(`copy ${JELLYFIN}: no space left`);
    expect(w.calls[0]).toBe("stop radarr");
    expect(w.calls.at(-1)).toBe("start radarr");
    expect(files()).toEqual([]);
    expect((await checkCopy(at(BACKUP))).volumes).toEqual({});
  });

  it("does not stop the service when the helper image cannot be pulled", async () => {
    const { w, snap } = await start();
    Object.assign(w.raw, {
      hasImage: async () => false,
      pull: async () => {
        throw new Error("registry down");
      },
    });
    await expect(snap(svc(RADARR), "radarr")).rejects.toThrow();
    expect(w.calls).toEqual([]);
  });

  it("copies once: a second run keeps the data from before the update", async () => {
    const { w, snap } = await start();
    await snap(svc(RADARR), "radarr");
    w.vols.set(RADARR, "newer");
    const n = w.calls.length;
    await snap(svc(RADARR), "radarr");
    expect(w.calls).toHaveLength(n);
    expect(get(`update/${BACKUP}/volumes/${RADARR}.tar`)).toBe("radarr 1");
  });

  it("without a container: copies what holds data once, starts nothing, and lets a new service pass", async () => {
    const { w, snap } = await start({ vols: { [RADARR]: "radarr 1", [JELLYFIN]: "" } });
    await snap(svc(RADARR, JELLYFIN, "loge-new-config"));
    expect(w.calls).toEqual([`save ${RADARR}`]);
    expect(Object.keys((await checkCopy(at(BACKUP))).volumes)).toEqual([RADARR]);
    w.vols.set(RADARR, "newer");
    await snap(svc(RADARR));
    expect(get(`update/${BACKUP}/volumes/${RADARR}.tar`)).toBe("radarr 1");
    expect([...w.vols.keys()]).toEqual([RADARR, JELLYFIN]);
  });

  it("without a container: stops when the copy fails or the volume cannot be read", async () => {
    for (const cmd of ["tar -cf", "ls -A"]) {
      const { w, snap } = await start({ tar: (c) => (c.includes(cmd) ? "I/O error" : undefined) });
      await expect(snap(svc(RADARR))).rejects.toThrow("I/O error");
      expect(w.calls.filter((c) => /^(start|stop)/.test(c))).toEqual([]);
      expect((await checkCopy(at(BACKUP))).volumes).toEqual({});
    }
  });

  it("a finished file that is not in the manifest is copied again: the service never got its new image", async () => {
    const { snap } = await start();
    put(`update/${BACKUP}/volumes/${RADARR}.tar`, "cut short before it counted");
    await snap(svc(RADARR), "radarr");
    expect(get(`update/${BACKUP}/volumes/${RADARR}.tar`)).toBe("radarr 1");
  });

  it("a copy that went missing is not made again from newer data, and the image stays", async () => {
    const { w, snap } = await start();
    await snap(svc(RADARR), "radarr");
    rmSync(join(at(BACKUP), "volumes", `${RADARR}.tar`));
    w.calls.length = 0;
    await expect(snap(svc(RADARR), "radarr")).rejects.toThrow(`the data of ${RADARR} is missing`);
    expect(w.calls).toEqual([]);
  });

  it("every Apply copies while there is a way back, and none without one", async () => {
    const w = world();
    const snap = () => updateSnapshot(w.docker, dir, () => {});
    expect(await snap()).toBeUndefined(); // never updated
    put(`update/${BACKUP}/data/loge.yaml`, "x"); // by the helper of an older release
    const plan = planOf({ from: "0.0.1", to: ME, status: "applying" });
    writePlan(dir, plan);
    expect(await snap()).toBeTypeOf("function"); // `loge apply` before the panel's own run
    finishPlan(dir, plan, "done");
    expect(await snap()).toBeTypeOf("function");
    // where /data is not known, an image change is refused instead of going without a copy
    const blind = await updateSnapshot(
      w.docker,
      dir,
      () => {},
      async () => undefined,
    );
    await expect(blind?.(svc(RADARR), "radarr")).rejects.toThrow("cannot be copied from here");
    await expect(blind?.(svc(RADARR))).resolves.toBeUndefined(); // a new service without data
    w.vols.set(RADARR, "radarr 1");
    await expect(blind?.(svc(RADARR))).rejects.toThrow("cannot be copied from here");
    rmSync(at(BACKUP), { recursive: true });
    expect(await snap()).toBeUndefined(); // backup gone
    finishPlan(dir, planOf({ kind: "rollback", from: NEWER, to: ME }), "done");
    expect(await snap()).toBeUndefined(); // rolled back
  });

  it("does not take an older helper's copy that lacks what /data has", async () => {
    put("loge.yaml", "x");
    put(`update/${BACKUP}/data/other`, "x");
    writePlan(dir, planOf({ from: "0.0.1", to: ME, status: "applying" }));
    await expect(updateSnapshot(world().docker, dir, () => {})).rejects.toThrow("has no loge.yaml");
  });
});

describe("the way back stays (history)", () => {
  it("an update whose Apply failed after the swap can still be rolled back, and is done after a good Apply", async () => {
    put("loge.yaml", "x");
    await backupData(dir, at(BACKUP));
    finishPlan(dir, planOf({ from: "0.0.1", to: ME, swapped: true }), "failed", "3 steps failed");
    expect(rollbackTarget(dir)).toMatchObject({ version: "0.0.1", backup: BACKUP });
    settlePlan(dir, { changed: 1, failed: 2 });
    expect(readPlan(dir)).toMatchObject({ status: "failed", result: { failed: 2 } });
    settlePlan(dir, { changed: 1, failed: 0 });
    expect(readPlan(dir)).toMatchObject({ status: "done", result: { failed: 0 } });
    expect(readPlan(dir)?.detail).toBeUndefined();
    expect(history(dir)).toHaveLength(1);
    expect(history(dir)[0]?.status).toBe("done");
    expect(rollbackTarget(dir)).toMatchObject({ version: "0.0.1", backup: BACKUP });
  });

  it("a good Apply does not touch an attempt that never swapped", () => {
    finishPlan(dir, planOf({ from: "0.0.1", to: ME }), "failed", "no");
    settlePlan(dir, { changed: 0, failed: 0 });
    expect(readPlan(dir)?.status).toBe("failed");
  });

  it("a dozen failed attempts do not push out the last good update and its copies", async () => {
    const w = await updated();
    for (let i = 0; i < 12; i++) finishPlan(dir, planOf({ at: `t${i}`, backup: `gone${i}` }), "failed");
    expect(history(dir)).toHaveLength(10);
    expect(history(dir)[0]?.at).toBe("t11");
    expect(rollbackTarget(dir)?.backup).toBe(BACKUP);
    expect(await updateSnapshot(w.docker, dir, () => {})).toBeTypeOf("function");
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
    expect(w.binds.get("loge-updater")).toEqual([`loge-data:${dir}`]); // started without `-v …:/data`: named here
    await new Promise((r) => setTimeout(r, 30));
    expect(lockHolder(dir)?.owner).toBe("panel update");
    alive = false;
    await until(() => !swapping());
    expect(readPlan(dir)).toMatchObject({ status: "failed" });
    expect(lockHolder(dir)).toBeUndefined();
  });

  it("Apply is refused in every process while the plan says so", () => {
    expect(applyProblem(dir)).toBeUndefined();
    writePlan(dir, planOf());
    expect(applyProblem(dir)).toContain("in progress");
    writePlan(dir, planOf({ status: "applying" }));
    expect(applyProblem(dir)).toContain("is taking over");
    writePlan(dir, planOf({ from: "0.0.1", to: ME, status: "applying" }));
    expect(applyProblem(dir)).toBeUndefined();
  });

  it("does not swap a container that Compose made, and says what to change", async () => {
    const w = world();
    compose = { project: "media", service: "loge", swapped: false };
    const go = startSwap(w.docker, dir, "update", { version: NEWER, image: "r/loge:99.0.0" }, () => {}, 5);
    await expect(go).rejects.toThrow(/project media, service loge.*r\/loge:99\.0\.0.*follow by themselves/);
    expect(w.calls).toEqual([]);
    expect(readPlan(dir)).toBeUndefined();
    expect(swapping()).toBe(false);
    expect(lockHolder(dir)).toBeUndefined();
  });

  it("still rolls back an update that was made from the panel under Compose", async () => {
    const w = await updated();
    w.raw.inspect = async () => undefined;
    compose = { project: "media", service: "loge", swapped: true };
    const to = rollbackTarget(dir);
    expect(to).toBeDefined();
    if (to) await startSwap(w.docker, dir, "rollback", to, () => {}, 5);
    expect(w.calls).toContain("create loge-updater");
    await until(() => !swapping());
  });

  it("a rollback is refused at once when its backup is incomplete", async () => {
    const w = await updated();
    rmSync(join(at(BACKUP), "volumes", `${RADARR}.tar`));
    const go = startSwap(w.docker, dir, "rollback", { version: "0.0.1", image: "x", backup: BACKUP }, () => {}, 5);
    await expect(go).rejects.toThrow(`the data of ${RADARR} is missing`);
    expect(w.calls).toEqual([]);
    expect(lockHolder(dir)).toBeUndefined();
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
    w.raw.call = async (m: string, p: string, body?: unknown) => {
      const x = await call(m, p, body);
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
    // an Apply that gets the lock the moment it is free must already find the plan it copies for
    const seen: (string | undefined)[] = [];
    const spy = setInterval(() => {
      if (!lockHolder(dir)) seen.push(readPlan(dir)?.status);
    }, 0);
    const holders: (string | undefined)[] = [];
    await answer(w, NEWER, () => holders.push(lockHolder(dir)?.owner));
    expect(await swap(w.docker, dir, 5000, FAST)).toBe(0);
    clearInterval(spy);
    expect(seen.filter((x) => x === "swapping")).toEqual([]);
    expect(holders).toEqual(["update helper"]);
    expect(lockHolder(dir)).toBeUndefined();
    expect(readPlan(dir)).toMatchObject({ status: "applying", swapped: true });
    await checkCopy(at(BACKUP));
    expect(get(`update/${BACKUP}/data/loge.yaml`)).toBe("mine");
    expect(w.calls.at(-1)).toBe("remove old");
    // this controller was started without `-v …:/data`: the new one still gets its volume, not an empty one
    expect(w.binds.get("localhost")).toEqual([`loge-data:${dir}`]);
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

  it("rollback: settings and volumes are the old ones, and the copy of now is gone", async () => {
    const w = await updated();
    rollback({ container: "localhost" });
    await answer(w, "0.0.1", () => {});
    expect(await swap(w.docker, dir, 5000, FAST)).toBe(0);
    expect(get("loge.yaml")).toBe("old settings");
    expect(Object.fromEntries(w.vols)).toEqual(OLD);
    expect(readdirSync(join(dir, "update")).sort()).toEqual([BACKUP, "history.json", "plan.json"]);
  });

  for (const [what, harm] of [
    ["is missing", () => rmSync(join(at(BACKUP), "volumes", `${RADARR}.tar`))],
    ["is a valid but empty archive", () => writeFileSync(join(at(BACKUP), "volumes", `${RADARR}.tar`), "")],
    ["has other bytes of the same length", () => put(`update/${BACKUP}/volumes/${RADARR}.tar`, "radarr X")],
    ["has no settings", () => rmSync(join(at(BACKUP), "data", "loge.yaml"))],
    ["has no manifest", () => rmSync(join(at(BACKUP), "manifest.json"))],
    ["has a damaged manifest", () => put(`update/${BACKUP}/manifest.json`, "{")],
  ] as const)
    it(`rollback: a backup that ${what} is refused before anything stops`, async () => {
      const w = await updated();
      harm();
      rollback();
      expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
      expect(w.calls).toEqual([]);
      asBefore(w);
      expect(history(dir)[0]).toMatchObject({
        status: "failed",
        detail: expect.stringContaining("nothing was changed"),
      });
    });

  it("rollback: nothing is emptied when the present data cannot be copied first", async () => {
    const w = await updated({ tar: (c) => (c.startsWith("tar -cf") ? "disk full" : undefined) });
    rollback();
    expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
    asBefore(w);
    expect(w.calls.some((c) => c.startsWith("restore"))).toBe(false);
    expect([...w.up].sort()).toEqual(["jellyfin", "old", "radarr"]);
    expect(has("update/now.part")).toBe(false);
  });

  it("rollback: when it fails half-way, newer images start on their own newer data again, not on the older", async () => {
    let n = 0;
    const w = await updated({ tar: (c) => (c.startsWith("rm") && ++n === 2 ? "disk full" : undefined) });
    const seen: string[] = [];
    const start = w.raw.start;
    w.raw.start = async (id: string) => {
      if (id === "radarr" || id === "jellyfin") seen.push(w.vols.get(`loge-${id}-config`) ?? "");
      return start(id);
    };
    rollback();
    expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
    asBefore(w);
    expect(seen.sort()).toEqual(["jellyfin 2", "radarr 2"]);
    expect(w.calls.at(-1)).toBe("start old");
    expect(has("update/now")).toBe(false);
    expect(rollbackTarget(dir)?.backup).toBe(BACKUP);
  });

  it("rollback: an older release that does not start gives everything back", async () => {
    const w = await updated();
    const start = w.raw.start;
    w.raw.start = async (id: string) => {
      if (id === "new") throw new Error("exec format error");
      return start(id);
    };
    rollback();
    expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
    asBefore(w);
    expect(history(dir)[0]?.detail).toContain("exec format error");
  });

  it("rollback: what cannot be put back stays stopped, no Apply starts it, and the next start puts it back", async () => {
    let broken = true;
    const w = await updated({ tar: (c) => (c.startsWith("rm") && broken ? "disk full" : undefined) });
    rollback();
    expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
    expect(w.up.has("old")).toBe(true);
    expect(w.up.has("radarr")).toBe(false);
    expect(applyProblem(dir)).toBeDefined();
    // still broken when the old controller starts: it runs, the newer images do not
    await recoverSwap(w.docker, dir, 5);
    expect(readPlan(dir)?.detail).toContain("could not be put back");
    expect(applyProblem(dir)).toContain("cut short");
    expect(w.up.has("radarr")).toBe(false);
    broken = false;
    await recoverSwap(w.docker, dir, 5);
    asBefore(w);
    expect(applyProblem(dir)).toBeUndefined();
    expect(w.up.has("radarr")).toBe(true);
  });

  it("rollback again after one cut short keeps the only copy of the newer data", async () => {
    let broken = true;
    const w = await updated({ tar: (c) => (c.startsWith("rm") && broken ? "disk full" : undefined) });
    rollback();
    await swap(w.docker, dir, 100, FAST);
    await recoverSwap(w.docker, dir, 5);
    const to = { version: "0.0.1", image: "x", backup: BACKUP };
    await expect(startSwap(w.docker, dir, "update", { version: NEWER, image: "x" })).rejects.toThrow("cut short");
    const inspect = w.raw.inspect;
    w.raw.inspect = async () => undefined;
    await startSwap(w.docker, dir, "rollback", to, () => {}, 10_000);
    w.raw.inspect = inspect;
    broken = false;
    const start = w.raw.start;
    w.raw.start = async (id: string) => {
      if (id === "new") throw new Error("no");
      return start(id);
    };
    expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
    asBefore(w);
    expect(w.up.has("radarr")).toBe(true);
  });
});

describe("the controller's networks across a swap", () => {
  const Networks = {
    bridge: { IPAddress: "172.17.0.2" },
    extra: { Aliases: ["second"] },
    loge: { Aliases: ["loge-panel"] },
    proxy: { Aliases: ["panel"], IPAMConfig: { IPv4Address: "172.30.1.50" }, IPAddress: "172.30.1.50" },
  };
  /** Docker that knows which networks a container is on; `refuse` fails a connect, and a start while connected. */
  const networked = (mode: string, refuse: (network: string, id: string) => string | undefined = () => undefined) => {
    const w = world();
    const on = new Map<string, Set<string>>([["old", new Set(Object.keys(Networks))]]);
    const bodies: Record<string, unknown> = {};
    const call = w.raw.call;
    w.raw.call = (async (m: string, p: string, body: Record<string, unknown>) => {
      const [, network = "", what] = /^\/networks\/([^/]+)\/(connect|disconnect)$/.exec(p) ?? [];
      if (what) {
        const id = String(body.Container);
        w.calls.push(`${what} ${id} ${network}`);
        const no = what === "connect" ? refuse(network, id) : undefined;
        if (no) throw new Error(no);
        if (what === "connect") on.get(id)?.add(network);
        else on.get(id)?.delete(network);
        bodies[`${what} ${id} ${network}`] = body.EndpointConfig;
        return undefined;
      }
      const x = await call(m, p);
      if (p.startsWith("/containers/create")) {
        bodies.create = body;
        on.set("new", new Set([(body.HostConfig as { NetworkMode: string }).NetworkMode]));
      }
      if (p === "/containers/loge/json")
        Object.assign(x as object, { HostConfig: { NetworkMode: mode }, NetworkSettings: { Networks } });
      return x;
    }) as typeof call;
    w.raw.start = async (id: string) => {
      w.calls.push(`start ${id}`);
      for (const n of on.get(id) ?? []) {
        const no = refuse(n, id);
        if (no) throw new Error(no);
      }
      if (id === "new") throw new Error("exec format error"); // each of these swaps ends in the way back
      w.up.add(id);
    };
    return { ...w, on, bodies };
  };
  const since = (calls: string[], what: string) => calls.slice(calls.indexOf(what) + 1);

  it("creates the new one on the first and connects the others before it starts", async () => {
    for (const kind of ["update", "rollback"] as const) {
      const w = networked("proxy");
      if (kind === "rollback") {
        await updated();
        rollback();
      } else writePlan(dir, planOf());
      expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
      expect(w.bodies.create).toMatchObject({
        HostConfig: { NetworkMode: "proxy" },
        NetworkingConfig: {
          EndpointsConfig: { proxy: { Aliases: ["panel"], IPAMConfig: { IPv4Address: "172.30.1.50" } } },
        },
      });
      const calls = since(w.calls, "create loge");
      expect(calls.slice(0, 4)).toEqual(["connect new bridge", "connect new extra", "connect new loge", "start new"]);
      expect(w.bodies["connect new bridge"]).toEqual({});
      expect(w.bodies["connect new extra"]).toEqual({ Aliases: ["second"] });
      // the old one is started with its own networks, which nobody touched
      expect(calls.filter((c) => /connect/.test(c))).toHaveLength(3);
      expect(calls.at(-1)).toBe("start old");
    }
  });

  for (const [what, no] of [
    ["was removed", "404 network proxy not found"],
    ["gave its address to another container", "403 Address already in use"],
  ] as const)
    it(`a network that ${what} meanwhile: the old controller runs again, on the other networks`, async () => {
      const w = networked("bridge", (n) => (n === "proxy" ? no : undefined));
      put("loge.yaml", "mine");
      writePlan(dir, planOf());
      expect(await swap(w.docker, dir, 100, FAST)).toBe(1);
      expect(w.calls).not.toContain("start new");
      expect(since(w.calls, "connect new proxy").slice(0, 3)).toEqual(["remove new", "rename old loge", "start old"]);
      expect(w.up.has("old")).toBe(true);
      expect([...(w.on.get("old") ?? [])].sort()).toEqual(["bridge", "extra", "loge"]);
      expect(w.bodies["connect old extra"]).toEqual({ Aliases: ["second"] });
      // never off the services' network
      expect(w.calls).not.toContain("disconnect old loge");
      expect(get("loge.yaml")).toBe("mine");
      for (const p of [readPlan(dir), history(dir)[0]])
        expect(p).toMatchObject({
          status: "failed",
          detail: expect.stringMatching(
            /did not start \(network proxy: .*runs again; .*no longer connected to network proxy/,
          ),
        });
      expect(history(dir)).toHaveLength(1);
      expect(lockHolder(dir)).toBeUndefined();
    });

  it("an old controller that does not start for another reason keeps its networks", async () => {
    const w = networked("bridge");
    writePlan(dir, planOf());
    w.raw.start = async (id: string) => {
      w.calls.push(`start ${id}`);
      throw new Error("port is already allocated");
    };
    await expect(swap(w.docker, dir, 100, FAST)).rejects.toThrow("port is already allocated");
    expect([...(w.on.get("old") ?? [])].sort()).toEqual(Object.keys(Networks));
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

  it("a rollback cut short gives this release its settings and data back at the next start", async () => {
    const w = await updated();
    rollback();
    // the helper dies while it unpacks the second volume
    const run = w.raw.runOnce;
    let n = 0;
    w.raw.runOnce = async (i: string, c: string[], b: string[]) => {
      if (c[2]?.startsWith("rm") && ++n === 2) {
        w.vols.set(JELLYFIN, "half");
        w.leftovers.add("tar-of-the-dead-helper");
        return new Promise(() => {});
      }
      return run(i, c, b);
    };
    void swap(w.docker, dir, 100, FAST);
    await until(() => n === 2);
    w.raw.runOnce = run;
    expect(applyProblem(dir)).toContain("in progress");
    let helper = true;
    w.raw.inspect = async (name: string) => (name === "loge-updater" && helper ? running : undefined);
    const recovering = recoverSwap(w.docker, dir, 5);
    await new Promise((r) => setTimeout(r, 30));
    expect(get("loge.yaml")).toBe("old settings"); // not while the helper is at work
    helper = false;
    await recovering;
    asBefore(w);
    expect(w.calls).toContain("remove tar-of-the-dead-helper");
    expect(w.up.has("radarr") && w.up.has("jellyfin")).toBe(true);
    expect(has("update/now")).toBe(false);
    expect(readPlan(dir)).toMatchObject({ status: "failed", detail: expect.stringContaining("runs on as before") });
    expect(lockHolder(dir)).toBeUndefined();
    put("loge.yaml", "newer still");
    await recoverSwap(w.docker, dir, 5); // once only
    expect(get("loge.yaml")).toBe("newer still");
  });

  it("an update cut short takes back what the new release did to the settings", async () => {
    put("loge.yaml", "mine");
    await backupData(dir, at(BACKUP));
    put("loge.yaml", "migrated");
    writePlan(dir, planOf());
    await recoverSwap(gone().docker, dir, 5);
    expect(get("loge.yaml")).toBe("mine");
    expect(readPlan(dir)?.status).toBe("failed");
  });
});
