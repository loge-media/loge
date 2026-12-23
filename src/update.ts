// Updates: which Loge releases exist (the X.Y.Z tags of Loge's own image), the swap to another release through a
// short-lived helper container, the backup it takes first, and the rollback from that backup. See docs/updates.md.
import {
  cpSync,
  existsSync,
  promises as fs,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { join } from "node:path";
import { NETWORK, type Service, versions, volumesOf } from "./catalog.ts";
import type { ContainerSummary, Docker } from "./docker.ts";
import { syncDir, writeDurable } from "./fsutil.ts";
import { http } from "./http.ts";
import { acquireRunLock, dropDeadLock, LockedError } from "./lock.ts";
import { type Change, type ImageConfig, type Inspect, likeSpec, parseRef, repoOf, self } from "./releases.ts";
import { ensureImage } from "./storage.ts";

export * from "./releases.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
// ------------------------------------------------------------------ the plan the controller and the helper share

export interface Plan {
  kind: "update" | "rollback";
  from: string;
  to: string;
  fromImage: string;
  toImage: string;
  /** name of the controller container */
  container: string;
  /** folder below <data>/update with the copy of /data and of the volumes */
  backup: string;
  status: "swapping" | "applying" | "done" | "failed";
  detail?: string;
  log: string[];
  at: string;
  done?: string;
  /** the planned release took over; also when bringing the services along then failed */
  swapped?: true;
  result?: { changed: number; failed: number };
}

const updDir = (dataDir: string) => join(dataDir, "update");

/** A controller stopped mid-write, or a power cut, leaves the old file, never half a new one. */
function writeJsonAtomic(path: string, value: unknown, indent?: number): void {
  writeDurable(path, JSON.stringify(value, null, indent), 0o600);
}

/**
 * Parsed JSON file, or undefined when it is missing. A file that does not parse (or fails `valid`) is moved aside as
 * `<name>.broken-<time>` with one log line, so the Updates tab and the next start keep working instead of throwing.
 */
function readJsonOrSetAside<T>(path: string, what: string, valid: (v: unknown) => boolean = () => true): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (valid(v)) return v as T;
  } catch {
    // falls through to setting the file aside
  }
  const aside = `${path}.broken-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    renameSync(path, aside);
    console.log(`${what} unreadable, moved to ${aside.slice(aside.lastIndexOf("/") + 1)}`);
  } catch (e) {
    console.log(`${what} unreadable and could not be moved aside: ${(e as Error).message}`);
  }
  return undefined;
}

export function readPlan(dataDir: string): Plan | undefined {
  const isPlan = (v: unknown) => typeof v === "object" && v !== null && typeof (v as Plan).status === "string";
  return readJsonOrSetAside<Plan>(join(updDir(dataDir), "plan.json"), "update plan", isPlan);
}

export function writePlan(dataDir: string, plan: Plan): void {
  mkdirSync(updDir(dataDir), { recursive: true });
  writeJsonAtomic(join(updDir(dataDir), "plan.json"), plan, 2);
}

export type HistoryEntry = Omit<Plan, "log">;

export function history(dataDir: string): HistoryEntry[] {
  return (
    readJsonOrSetAside<HistoryEntry[]>(join(updDir(dataDir), "history.json"), "update history", Array.isArray) ?? []
  );
}

/** Close a plan: status, time, and an entry in the history (newest first, ten kept). */
export function finishPlan(dataDir: string, plan: Plan, status: "done" | "failed", detail?: string): void {
  plan.status = status;
  plan.detail = detail;
  plan.done = new Date().toISOString();
  writePlan(dataDir, plan);
  const { log: _, ...entry } = plan;
  writeJsonAtomic(join(updDir(dataDir), "history.json"), [entry, ...history(dataDir)].slice(0, 10));
}

export interface RollbackTarget {
  version: string;
  image: string;
  since: string;
  backup: string;
}

/**
 * The release the last update came from, while its backup exists. An attempt that never swapped Loge changed nothing and
 * is skipped; one that did and failed afterwards needs the way back most.
 */
export function rollbackTarget(dataDir: string): RollbackTarget | undefined {
  const last = history(dataDir).find((h) => h.status === "done" || h.swapped);
  if (last?.kind !== "update" || last.to !== versions.loge) return undefined;
  if (!existsSync(join(updDir(dataDir), last.backup, "data"))) return undefined;
  return { version: last.from, image: last.fromImage, since: last.done ?? last.at, backup: last.backup };
}

/** Where a rollback keeps the settings it replaces, until the older release answers. */
const NOW = "now";
const helperName = (container: string) => `${container}-updater`;
const RESTORE = "restore volume";
const HELPER_OWNER = "update helper";
/** Who holds the run lock during a swap: first the controller, then the helper that stopped it. */
const SWAP_OWNERS = ["panel update", "panel rollback", HELPER_OWNER];

let underWay = false;
/** True from "Update" until the helper stops this controller, or until the attempt has failed. */
export const swapping = () => underWay;

// ------------------------------------------------------------------ controller side: start the helper

/**
 * Holds the run lock from here until the helper stops this process: no job, `loge apply` or backup may change /data or the
 * containers while the image is pulled and the helper starts.
 */
export async function startSwap(
  docker: Docker,
  dataDir: string,
  kind: Plan["kind"],
  to: { version: string; image: string; backup?: string; changes?: Change[] },
  log: (m: string) => void = console.log,
  everyMs = 2000,
): Promise<Plan> {
  const me = await self(docker, dataDir);
  if (!me) throw new Error("Loge does not run in a container here; update it the way you installed it");
  if (!me.dataSource) throw new Error(`no volume or folder is mounted at ${dataDir}`);
  const cur = readPlan(dataDir);
  if (swapping() || (cur && (cur.status === "swapping" || cur.status === "applying")))
    throw new Error("an update is already in progress");
  const backup =
    kind === "update"
      ? `${versions.loge}-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`
      : (to.backup ?? "");
  if (kind === "rollback" && !existsSync(join(updDir(dataDir), backup, "data")))
    throw new Error("the backup of the last update is gone; nothing to roll back to");

  const lock = acquireRunLock(dataDir, `panel ${kind}`, log);
  underWay = true;
  const over = () => {
    lock.release();
    underWay = false;
  };
  let plan: Plan | undefined;
  let helper: string | undefined;
  try {
    if (kind === "update") await updateSpaceCheck(docker, dataDir, to.changes ?? [], undefined, log);

    // This image under its version, so a rollback finds it even when it was started as :latest.
    const ref = parseRef(process.env.LOGE_IMAGE ?? me.image);
    const fromImage = `${repoOf(ref)}:${versions.loge}`;
    await docker.tag(me.imageId, repoOf(ref), versions.loge);
    await ensureImage(docker, to.image);

    for (const n of [`${me.name}-updater`, `${me.name}-previous`]) {
      const x = await docker.inspect(n);
      if (x && !x.State.Running) await docker.remove(x.Id);
      else if (x) throw new Error(`container ${n} is running; an update seems to be in progress`);
    }
    // of a rollback that was cut short long ago: not to be taken for this one's
    rmSync(join(updDir(dataDir), NOW), { recursive: true, force: true });
    plan = {
      kind,
      from: versions.loge,
      to: to.version,
      fromImage,
      toImage: to.image,
      container: me.name,
      backup,
      status: "swapping",
      log: [],
      at: new Date().toISOString(),
    };
    writePlan(dataDir, plan);
    // The helper runs this (known good) image with the controller's mounts, so it sees /data and the Docker socket.
    helper = (
      await docker.call<{ Id: string }>("POST", `/containers/create?name=${encodeURIComponent(helperName(me.name))}`, {
        Image: me.imageId,
        Cmd: ["swap"],
        Env: me.raw.Config.Env ?? [],
        Labels: { "loge.helper": "true" },
        HostConfig: {
          Binds: me.raw.HostConfig.Binds ?? null,
          Mounts: me.raw.HostConfig.Mounts ?? null,
          NetworkMode: NETWORK,
          AutoRemove: true,
        },
      })
    ).Id;
    await docker.start(helper);
  } catch (e) {
    if (helper) await docker.remove(helper).catch(() => {});
    try {
      if (plan) finishPlan(dataDir, plan, "failed", `${(e as Error).message}; nothing was changed`);
    } finally {
      over();
    }
    throw e;
  }
  void watchHelper(docker, dataDir, plan, everyMs).finally(over);
  return plan;
}

/**
 * The helper stops this process, so seeing the helper end means it died early (killed, out of memory): close the plan.
 * Without this Loge would refuse every Apply, job and update until its next restart.
 */
async function watchHelper(docker: Docker, dataDir: string, plan: Plan, everyMs: number): Promise<void> {
  for (;;) {
    await new Promise((r) => setTimeout(r, everyMs).unref());
    if (await helperRuns(docker, plan)) continue;
    try {
      const now = readPlan(dataDir);
      if (now?.status === "swapping")
        finishPlan(dataDir, now, "failed", `the helper stopped before it began; Loge ${plan.from} kept running`);
    } catch (e) {
      console.error(`update: ${(e as Error).message}`);
    }
    return;
  }
}

/** Docker not answering is not "gone": then the next look decides. */
async function helperRuns(docker: Docker, plan: Plan): Promise<boolean> {
  try {
    return !!(await docker.inspect(helperName(plan.container)))?.State.Running;
  } catch {
    return true;
  }
}

// ------------------------------------------------------------------ helper side: `loge swap`

/**
 * Not part of the copy of /data, and left alone by a restore: the copies themselves, and the bundles of `loge export`
 * (src/backup.ts), which a rollback must not delete.
 */
const KEPT = new Set(["update", "backup"]);
/** Locks and half-written files belong to a running process, not to the settings. */
const isTransient = (name: string) => /^(run|state\.json)\.lock(\.|$)|\.tmp$/.test(name);
const entries = (dir: string) => readdirSync(dir).filter((e) => !KEPT.has(e) && !isTransient(e));

const copyInto = (from: string, to: string) => {
  mkdirSync(to, { recursive: true });
  for (const e of entries(from)) cpSync(join(from, e), join(to, e), { recursive: true, preserveTimestamps: true });
};

/** `<to>/data` appears only once it is complete. */
export function backupData(dataDir: string, to: string): void {
  const part = `${to}.part`;
  for (const d of [to, part]) rmSync(d, { recursive: true, force: true });
  try {
    copyInto(dataDir, join(part, "data"));
    renameSync(part, to);
  } catch (e) {
    rmSync(part, { recursive: true, force: true });
    throw e;
  }
}

/** Copied next to the settings first: a full disk or a missing file is found while the current ones are still there. */
export function restoreData(dataDir: string, from: string): void {
  const src = join(from, "data");
  if (!existsSync(src)) throw new Error(`no backup at ${src}`);
  const staged = join(updDir(dataDir), "restoring");
  rmSync(staged, { recursive: true, force: true });
  try {
    copyInto(src, staged);
    for (const e of entries(dataDir)) rmSync(join(dataDir, e), { recursive: true, force: true });
    for (const e of readdirSync(staged)) renameSync(join(staged, e), join(dataDir, e));
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

/** Older backups go when a new update starts; only the newest one is kept. */
function dropOldBackups(dataDir: string, keep: string): void {
  for (const e of readdirSync(updDir(dataDir), { withFileTypes: true }))
    if (e.isDirectory() && e.name !== keep) rmSync(join(updDir(dataDir), e.name), { recursive: true, force: true });
}

/** What `restoreVolumes` did so far, for the way back when it fails. */
interface Restored {
  /** container → the volume it was stopped for */
  stopped: Map<string, string>;
  /** the volume being unpacked: incomplete until it is done */
  open?: string;
  done: string[];
}

/** Volumes copied before an update go back in place; the containers using them are stopped first. */
async function restoreVolumes(
  docker: Docker,
  dataSource: string,
  dataDir: string,
  backup: string,
  log: (m: string) => void,
  state: Restored,
): Promise<void> {
  const dir = join(updDir(dataDir), backup, "volumes");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".tar")) : [];
  if (!files.length) return;
  const helper = versions.images.helper as string;
  await ensureImage(docker, helper, log);
  const sh = (cmd: string, binds: string[]) =>
    docker.runOnce(helper, ["sh", "-c", cmd], binds, undefined, undefined, 3600_000);
  // every copy is read through before the first volume is emptied; through a pipe, as busybox tar only skips from
  // header to header in a file and would not see that its end is missing
  for (const f of files) {
    const r = await sh(`cat /b/update/${backup}/volumes/${f} | tar -tf - >/dev/null`, [`${dataSource}:/b:ro`]);
    if (r.code !== 0) throw new Error(`the copy of ${f.slice(0, -4)} cannot be read: ${r.output.trim()}`);
  }
  for (const f of files) {
    const vol = f.slice(0, -4);
    log(`${RESTORE} ${vol}`); // on disk first: how the next start knows a cut short rollback got this far
    const users = await docker.call<ContainerSummary[]>(
      "GET",
      `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ volume: [vol] }))}`,
    );
    for (const c of users)
      if (c.State === "running") {
        state.stopped.set(c.Id, vol);
        await docker.stop(c.Id);
      }
    state.open = vol;
    const r = await sh(`rm -rf /v/..?* /v/.[!.]* /v/* && tar -xf /b/update/${backup}/volumes/${f} -C /v`, [
      `${vol}:/v`,
      `${dataSource}:/b:ro`,
    ]);
    if (r.code !== 0) throw new Error(`restore ${vol}: ${r.output.trim()}`);
    state.open = undefined;
    state.done.push(vol);
  }
}

async function waitPanel(docker: Docker, id: string, url: string, version: string, ms: number): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const st = await docker
      .call<{ State: { Status: string; ExitCode: number }; RestartCount: number }>("GET", `/containers/${id}/json`)
      .catch(() => undefined);
    if (!st) throw new Error("the container is gone");
    // exited once already (the restart policy would keep trying): no need to wait any longer
    if (st.RestartCount > 0 || ["exited", "dead", "restarting"].includes(st.State.Status))
      throw new Error(`the container exited with code ${st.State.ExitCode}`);
    try {
      const r = await http(url, { timeoutMs: 3000 });
      if (r.status === 200 && (JSON.parse(r.text) as { version?: string }).version === version) return;
    } catch {}
    await wait(2000);
  }
  throw new Error(`no answer within ${ms / 1000} s`);
}

/** The run lock for the helper. The controller it stopped can hold none any more, however it ended. */
async function helperLock(dataDir: string, ms: number): Promise<{ release(): void }> {
  dropDeadLock(dataDir, SWAP_OWNERS);
  const t0 = Date.now();
  for (;;) {
    try {
      return acquireRunLock(dataDir, HELPER_OWNER);
    } catch (e) {
      if (!(e instanceof LockedError) || Date.now() - t0 > ms) throw e;
    }
    await wait(250);
  }
}

/** Run by the helper container: replace the controller with the planned image, or put the old one back. */
export async function swap(
  docker: Docker,
  dataDir: string,
  timeoutMs = 180_000,
  { startMs = 3000, lockMs = 10_000 } = {},
): Promise<number> {
  const plan = readPlan(dataDir);
  if (plan?.status !== "swapping") {
    console.error("no update planned");
    return 2;
  }
  const log = (m: string) => {
    const line = `${new Date().toISOString().slice(11, 19)} ${m}`;
    console.log(line);
    plan.log.push(line);
    writePlan(dataDir, plan);
  };
  await wait(startMs); // the panel answers the request that started us
  const old = await docker.call<Inspect>("GET", `/containers/${encodeURIComponent(plan.container)}/json`);
  const oldImage = (await docker.call<{ Config: ImageConfig }>("GET", `/images/${old.Image}/json`)).Config;
  const data = old.Mounts.find((m) => m.Destination.replace(/\/+$/, "") === dataDir.replace(/\/+$/, ""));
  const dataSource = data ? (data.Type === "volume" ? data.Name : data.Source) : undefined;
  const port = (old.Config.Env ?? []).find((e) => e.startsWith("LOGE_PORT="))?.slice(10) || "8080";
  const backupDir = join(updDir(dataDir), plan.backup);
  const nowDir = join(updDir(dataDir), NOW);

  let lock: { release(): void } | undefined;
  let renamed = false;
  let id: string | undefined;
  let copied = false; // the copy of the settings as they were before this swap is complete
  const volumes: Restored = { stopped: new Map(), done: [] };

  /** Everything back as it was. One step that fails must not keep the old controller from starting. */
  const undo = async (why: string): Promise<number> => {
    const left: string[] = [];
    const attempt = async (what: string, fn: () => unknown) => {
      try {
        await fn();
      } catch (e) {
        console.error(`${what}: ${(e as Error).message}`);
        left.push(`${what} failed: ${(e as Error).message}`);
      }
    };
    if (id) {
      const created = id;
      for (const l of (await docker.logs(created, 10).catch(() => "")).trim().split("\n").filter(Boolean))
        await attempt("log", () => log(`  | ${l}`));
      await attempt("removing the new container", () => docker.remove(created));
    }
    const before = plan.kind === "update" ? backupDir : nowDir;
    let kept = false;
    if (copied)
      await attempt("putting the settings back", () => {
        kept = true;
        restoreData(dataDir, before);
        kept = false;
      });
    // a failed attempt keeps the backup of the last good update, so that one can still be rolled back
    if (!kept) await attempt("removing the copy", () => rmSync(before, { recursive: true, force: true }));
    for (const [ct, vol] of volumes.stopped)
      if (vol !== volumes.open) await attempt("starting a service again", () => docker.start(ct));
    if (volumes.done.length) left.push(`already back to before the update: ${volumes.done.join(", ")}`);
    if (volumes.open) left.push(`${volumes.open} is incomplete and its service stays stopped; roll back again`);
    if (renamed) await attempt("renaming the old container", () => docker.rename(old.Id, plan.container));
    const detail = [why, `Loge ${plan.from} runs again`, ...left].join("; ");
    await attempt("saving the result", () => finishPlan(dataDir, plan, "failed", detail));
    lock?.release();
    await docker.start(old.Id);
    return 1;
  };

  try {
    log(`stop ${plan.container} (Loge ${plan.from})`);
    await docker.stop(old.Id);
    lock = await helperLock(dataDir, lockMs);
    if (plan.kind === "update") {
      backupData(dataDir, backupDir);
      copied = true;
      log(`settings copied to update/${plan.backup}`);
    } else {
      if (!dataSource) throw new Error(`nothing is mounted at ${dataDir}`);
      backupData(dataDir, nowDir);
      copied = true;
      restoreData(dataDir, backupDir);
      log(`settings from update/${plan.backup} restored`);
      await restoreVolumes(docker, dataSource, dataDir, plan.backup, log, volumes);
    }
  } catch (e) {
    return undo((e as Error).message);
  }

  try {
    await docker.rename(old.Id, `${plan.container}-previous`);
    renamed = true;
    id = (
      await docker.call<{ Id: string }>(
        "POST",
        `/containers/create?name=${encodeURIComponent(plan.container)}`,
        likeSpec(old, oldImage, plan.toImage),
      )
    ).Id;
    await docker.start(id);
    log(`Loge ${plan.to} started (${plan.toImage}), waiting for its panel`);
    await waitPanel(docker, id, `http://${plan.container}:${port}/api/state`, plan.to, timeoutMs);
  } catch (e) {
    return undo(`Loge ${plan.to} did not start (${(e as Error).message})`);
  }
  // From here on the new controller is in charge: what fails now only leaves something lying around.
  await docker.remove(old.Id).catch((e: Error) => console.error(`removing the old container: ${e.message}`));
  try {
    if (plan.kind === "update") dropOldBackups(dataDir, plan.backup);
    else rmSync(nowDir, { recursive: true, force: true });
  } catch (e) {
    console.error(`removing old copies: ${(e as Error).message}`);
  }
  // before the new controller reads "applying": its Apply needs the lock
  lock.release();
  plan.status = "applying";
  plan.swapped = true;
  log(`panel of Loge ${plan.to} is up; it now brings the services to its versions`);
  return 0;
}

// ------------------------------------------------------------------ room for the copies

/** Rebuilt by the service itself (Jellyfin's transcode segments and resized images): not copied before an update. */
const isCache = (v: string) => /^loge-.+-cache$/.test(v);
/** The named volumes the update copies: Loge's own, not the NAS mounts and not the caches. */
export const copiedVolumes = (vols: string[]) =>
  vols.filter((v) => v.startsWith("loge-") && !v.startsWith("loge-nas-") && !isCache(v));

function freeSpace(path: string): number | undefined {
  try {
    const s = statfsSync(path);
    return s.bavail * s.bsize;
  } catch {
    return undefined;
  }
}

/** Bytes in a folder tree (files only, symlinks not followed); unreadable entries count 0. */
function treeSize(path: string): number {
  let n = 0;
  try {
    const st = lstatSync(path);
    if (!st.isDirectory()) return st.isFile() ? st.size : 0;
    for (const e of readdirSync(path)) n += treeSize(join(path, e));
  } catch {}
  return n;
}

const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(bytes < 10 * 2 ** 30 ? 1 : 0)} GB`;
/** Kept free on top of the copies, for state.json, panel.db and the logs written meanwhile. */
const SPARE = 2 ** 30;

interface DiskUsage {
  Volumes?: { Name: string; UsageData?: { Size: number } | null }[] | null;
  Containers?:
    | (Pick<ContainerSummary, "Image" | "Labels"> & { Mounts?: { Type: string; Name?: string }[] | null })[]
    | null;
}

/**
 * Before an update: is there room in the data folder for the copy of /data and of the volumes of the services whose
 * image the release changes? Throws a sentence for the Updates tab when not. When the sizes cannot be read (old daemon,
 * an error, a size of -1) the update is not blocked: one log line says so.
 */
export async function updateSpaceCheck(
  docker: Pick<Docker, "call">,
  dataDir: string,
  changes: Change[],
  freeBytes: (path: string) => number | undefined = freeSpace,
  log: (m: string) => void = console.log,
): Promise<void> {
  let settings = 0;
  try {
    for (const e of readdirSync(dataDir)) if (!KEPT.has(e)) settings += treeSize(join(dataDir, e));
  } catch {}
  const keys = new Set(changes.map((c) => c.what));
  const refs = new Set([...keys].map((k) => versions.images[k]).filter(Boolean));
  let volumes = 0;
  const services = new Set<string>();
  try {
    const df = await docker.call<DiskUsage>("GET", "/system/df");
    const size = new Map((df.Volumes ?? []).map((v) => [v.Name, v.UsageData?.Size ?? -1]));
    const counted = new Set<string>();
    for (const c of df.Containers ?? []) {
      const svc = c.Labels?.["loge.service"];
      if (!svc || !(keys.has(svc) || refs.has(c.Image))) continue;
      const vols = copiedVolumes((c.Mounts ?? []).filter((m) => m.Type === "volume").map((m) => m.Name ?? ""));
      for (const v of vols) {
        if (counted.has(v)) continue;
        const n = size.get(v) ?? -1;
        if (n < 0) throw new Error(`no size for volume ${v}`);
        counted.add(v);
        volumes += n;
      }
      if (vols.length) services.add(svc);
    }
  } catch (e) {
    log(`update: cannot tell how much the volume copies need (${(e as Error).message}); not checking the free space`);
    return;
  }
  const free = freeBytes(dataDir);
  if (free === undefined) {
    log(`update: cannot read the free space of ${dataDir}; not checking it`);
    return;
  }
  const needed = settings + volumes;
  if (free >= needed + SPARE) return;
  const what = services.size ? `settings and the volumes of ${[...services].sort().join(", ")}` : "settings";
  throw new Error(
    `The update copies ${gb(needed)} (${what}) to ${join(dataDir, "update")} first, but only ${gb(free)} are free there. Free some space and try again.`,
  );
}

/** On disk before it counts: a copy cut short by a power failure must not look finished. */
async function syncFile(path: string): Promise<void> {
  const f = await fs.open(path, "r");
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}

/**
 * Before a container gets a new image after an update: stop it and copy its named volumes. All of a service's volumes or
 * none; when it fails, the service runs on with its old image and the step fails with the reason.
 */
export function snapshotter(
  docker: Docker,
  dataSource: string,
  dataDir: string,
  backup: string,
  log: (m: string) => void,
): (svc: Service, containerId: string) => Promise<void> {
  return async (svc, id) => {
    const dir = join(updDir(dataDir), backup, "volumes");
    const file = (v: string) => join(dir, `${v}.tar`);
    // one that is there is from before the first new image; copying again could save what a new version changed
    const vols = copiedVolumes(volumesOf(svc)).filter((v) => !existsSync(file(v)));
    if (!vols.length) return;
    const helper = versions.images.helper as string;
    await ensureImage(docker, helper, log);
    mkdirSync(dir, { recursive: true });
    try {
      await docker.stop(id);
      for (const v of vols) {
        log(`copy volume ${v} before ${svc.id} gets its new image`);
        const r = await docker.runOnce(
          helper,
          ["tar", "-cf", `/b/update/${backup}/volumes/${v}.tar.part`, "-C", "/v", "."],
          [`${v}:/v:ro`, `${dataSource}:/b`],
          undefined,
          undefined,
          3600_000,
        );
        if (r.code !== 0) throw new Error(`copy ${v}: ${r.output.trim()}`);
        await syncFile(`${file(v)}.part`);
      }
      for (const v of vols) renameSync(`${file(v)}.part`, file(v));
      syncDir(dir);
    } catch (e) {
      // the service first: tidying up may fail for the same reason as the copy
      await docker.start(id).catch((x: Error) => log(`${svc.id} could not be started again: ${x.message}`));
      for (const v of vols) for (const f of [`${file(v)}.part`, file(v)]) rmSync(f, { recursive: true, force: true });
      throw e;
    }
  };
}

/**
 * The copies for any Apply after an update, not only the one right after the swap: a service whose image could not be
 * pulled then gets it later, and "Roll back" must still find its data. Undefined when there is nothing to roll back to.
 */
export async function updateSnapshot(
  docker: Docker,
  dataDir: string,
  log: (m: string) => void,
  whoami: (docker: Docker, dataDir: string) => Promise<{ dataSource?: string } | undefined> = self,
): Promise<ReturnType<typeof snapshotter> | undefined> {
  const plan = readPlan(dataDir);
  const going = plan?.status === "applying" && plan.kind === "update" && plan.to === versions.loge;
  const backup = going ? plan.backup : rollbackTarget(dataDir)?.backup;
  if (!backup) return undefined;
  const source = (await whoami(docker, dataDir))?.dataSource;
  return source ? snapshotter(docker, source, dataDir, backup, log) : undefined;
}

// ------------------------------------------------------------------ new controller side: finish after the swap

/**
 * At start, before anything reads /data: a rollback whose helper died may have left the older release's settings under
 * this one, which it was leaving. They go back to what they were. Returns true when it did that.
 */
export async function recoverRollback(docker: Docker, dataDir: string): Promise<boolean> {
  const plan = readPlan(dataDir);
  if (plan?.status !== "swapping" || plan.kind !== "rollback" || plan.to === versions.loge) return false;
  const now = join(updDir(dataDir), NOW);
  if (!existsSync(join(now, "data")) || (await helperRuns(docker, plan))) return false;
  restoreData(dataDir, now);
  rmSync(now, { recursive: true, force: true });
  return true;
}

/**
 * At start: if a swap brought this controller in, wait for the helper's go and report back; the caller then runs Apply.
 * Returns the plan to finish with an Apply run, or undefined. A plan whose helper died is finished or closed here.
 */
export async function pendingPlan(docker: Docker, dataDir: string, everyMs = 2000): Promise<Plan | undefined> {
  for (let i = 0; i < 150; i++) {
    let plan = readPlan(dataDir);
    if (!plan || plan.done) return undefined;
    if (plan.status === "swapping" && !(await helperRuns(docker, plan))) {
      plan = readPlan(dataDir); // the helper's last word may have come just now
      if (plan?.status !== "swapping") continue;
      dropDeadLock(dataDir, SWAP_OWNERS);
      if (plan.to !== versions.loge) {
        // We are the old controller: the helper died before the new one was there.
        const more = plan.log.some((l) => l.includes(` ${RESTORE} `))
          ? "; the data of some services may be half restored and they may be stopped: roll back again"
          : "";
        finishPlan(dataDir, plan, "failed", `the update stopped half-way; Loge ${plan.from} kept running${more}`);
        return undefined;
      }
      plan.log.push(
        `${new Date().toISOString().slice(11, 19)} the update helper stopped early; Loge ${plan.to} finishes the update itself`,
      );
      plan.status = "applying";
      await cleanAfterHelper(docker, dataDir, plan);
    }
    if (plan.status === "applying") {
      if (plan.to !== versions.loge) {
        const why = `Loge ${versions.loge} runs instead of ${plan.to}; press Apply to bring the services to this release`;
        finishPlan(dataDir, plan, "failed", why);
        return undefined;
      }
      plan.swapped = true; // a helper of an older release does not say so
      writePlan(dataDir, plan);
      return plan;
    }
    if (plan.status !== "swapping") return undefined;
    await wait(everyMs);
  }
  return undefined;
}

/** What the helper would have removed: the old controller (never one that runs) and the copies nobody needs now. */
async function cleanAfterHelper(docker: Docker, dataDir: string, plan: Plan): Promise<void> {
  try {
    if (plan.kind === "update") dropOldBackups(dataDir, plan.backup);
    else rmSync(join(updDir(dataDir), NOW), { recursive: true, force: true });
    const x = await docker.inspect(`${plan.container}-previous`);
    if (x && !x.State.Running) await docker.remove(x.Id);
  } catch (e) {
    console.error(`update: cleaning up after the helper: ${(e as Error).message}`);
  }
}
