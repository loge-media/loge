// Updates: which Loge releases exist (the X.Y.Z tags of Loge's own image), the swap to another release through a
// short-lived helper container, the backup it takes first, and the rollback from that backup. See docs/updates.md.
import {
  existsSync,
  promises as fs,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statfsSync,
} from "node:fs";
import { join } from "node:path";
import { NETWORK, type Service, versions, volumesOf } from "./catalog.ts";
import type { ContainerSummary, Docker } from "./docker.ts";
import { syncDir, writeDurable } from "./fsutil.ts";
import { http } from "./http.ts";
import { pullOwn } from "./images.ts";
import { acquireRunLock, dropDeadLock, LockedError, type RunLock } from "./lock.ts";
import { connect, startAgain } from "./networks.ts";
import {
  type Change,
  endpointsOf,
  type ImageConfig,
  type Inspect,
  likeSpec,
  mountsWithData,
  parseRef,
  repoOf,
  self,
} from "./releases.ts";
import {
  backupData,
  checkCopy,
  copiedVolumesOf,
  dropCopy,
  hasManifest,
  KEPT,
  restoreData,
  sealCopy,
  updDir,
  VolumeCopies,
  withData,
} from "./update-copy.ts";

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
  /** Loge's image was changed outside the panel (src/external-update.ts): copies are made, but there is no "Roll back" */
  external?: true;
  /** external: how often Loge started while the services were following */
  starts?: number;
  /** containers a rollback stopped to restore their volumes; started again when it is undone */
  stopped?: string[];
  result?: { changed: number; failed: number };
}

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

const isPlan = (v: unknown) => typeof v === "object" && v !== null && typeof (v as Plan).status === "string";

/** The plan for `loge doctor`, which only looks: `broken` names the files that cannot be read, and they stay in place. */
export function peekPlan(dataDir: string): { plan?: Plan; broken: string[] } {
  const broken: string[] = [];
  const peek = (name: string, valid: (v: unknown) => boolean): unknown => {
    const path = join(updDir(dataDir), name);
    if (!existsSync(path)) return undefined;
    try {
      const v: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (valid(v)) return v;
    } catch {}
    broken.push(path);
    return undefined;
  };
  const plan = peek("plan.json", isPlan) as Plan | undefined;
  peek("history.json", Array.isArray);
  return { plan, broken };
}

export function readPlan(dataDir: string): Plan | undefined {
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

/** An entry that says which release the services were last brought to; what never swapped Loge changed nothing. */
const installed = (h: HistoryEntry) => h.status === "done" || !!h.swapped;

/**
 * Close a plan: status, time, and an entry in the history. Newest first, ten kept, and always the last one that swapped
 * Loge: the way back and the copies of later Applies hang on it, however many attempts failed since.
 */
export function finishPlan(dataDir: string, plan: Plan, status: "done" | "failed", detail?: string): void {
  plan.status = status;
  plan.detail = detail;
  plan.done = new Date().toISOString();
  writePlan(dataDir, plan);
  const { log: _, ...entry } = plan;
  const all = [entry, ...history(dataDir)];
  const last = all.findIndex(installed);
  writeHistory(dataDir, last < 10 ? all.slice(0, 10) : [...all.slice(0, 9), all[last] as HistoryEntry]);
}
const writeHistory = (dataDir: string, all: HistoryEntry[]) =>
  writeJsonAtomic(join(updDir(dataDir), "history.json"), all);

/** After any full Apply: an update or rollback whose steps had failed is done once one Apply went through. */
export function settlePlan(dataDir: string, res: { changed: number; failed: number }): void {
  const plan = readPlan(dataDir);
  if (plan?.status !== "failed" || !(plan.swapped || plan.external) || plan.to !== versions.loge) return;
  plan.result = { changed: res.changed, failed: res.failed };
  plan.detail = res.failed ? stepsFailed(plan, res.failed) : undefined;
  if (!res.failed) plan.status = "done";
  amendPlan(dataDir, plan);
}
/** A closed plan that changed: saved, also in its entry of the history. */
function amendPlan(dataDir: string, plan: Plan): void {
  writePlan(dataDir, plan);
  const { log: _, ...entry } = plan;
  writeHistory(
    dataDir,
    history(dataDir).map((h) => (h.at === plan.at ? entry : h)),
  );
}
export const stepsFailed = (plan: Plan, n: number) =>
  `Loge ${plan.to} runs, but ${n} step${n === 1 ? "" : "s"} failed. Apply again to finish; what is done stays done.`;

/** The release the last update or rollback brought in; undefined when there was none. */
export const installedRelease = (dataDir: string): string | undefined => history(dataDir).find(installed)?.to;

export interface RollbackTarget {
  version: string;
  image: string;
  since: string;
  backup: string;
}

/**
 * The release the last update came from, while its backup exists. One that failed after the swap needs the way back most.
 * A backup without a manifest is none: nothing shows that it is complete.
 */
export function rollbackTarget(dataDir: string): RollbackTarget | undefined {
  const last = lastUpdate(dataDir);
  if (!last || last.external) return undefined;
  return { version: last.from, image: last.fromImage, since: last.done ?? last.at, backup: last.backup };
}

/** The update that brought this release in, while its copies exist. */
function lastUpdate(dataDir: string): HistoryEntry | undefined {
  const last = history(dataDir).find((h) => installed(h) || h.external);
  if (last?.kind !== "update" || last.to !== versions.loge) return undefined;
  return hasManifest(join(updDir(dataDir), last.backup)) ? last : undefined;
}

export const backupName = (from: string) => `${from}-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`;

/** Where a rollback keeps the settings and volumes it replaces, until the older release answers. */
const NOW = "now";
const helperName = (container: string) => `${container}-updater`;
const HELPER_OWNER = "update helper";
/** Who holds the run lock during a swap: first the controller, then the helper that stopped it. */
const SWAP_OWNERS = ["panel update", "panel rollback", HELPER_OWNER];

export const nowDir = (dataDir: string) => join(updDir(dataDir), NOW);

/** A rollback this release was leaving by, cut short, with what it replaced not back in place yet. */
const halfRolledBack = (dataDir: string, plan: Plan | undefined): plan is Plan =>
  plan?.kind === "rollback" &&
  plan.from === versions.loge &&
  plan.status === "failed" &&
  !plan.swapped &&
  hasManifest(nowDir(dataDir));

/** Why no Apply may touch the services now, asked under the run lock; whatever process it runs in. */
export function applyProblem(dataDir: string): string | undefined {
  const plan = readPlan(dataDir);
  if (plan?.status === "swapping")
    return `an update from Loge ${plan.from} to ${plan.to} is in progress; if it was cut short, start the container ${plan.container} first`;
  if (plan?.status === "applying" && plan.to !== versions.loge)
    return `Loge ${plan.to} is taking over; this is ${versions.loge}`;
  if (halfRolledBack(dataDir, plan))
    return "a rollback was cut short and the services' data could not be put back yet; restart Loge or roll back again";
  return undefined;
}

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
  // Compose would not hear of it: the next time it creates the container anew, the image in its file is back, an older
  // release on data a newer one has used. The way back stays open for an update that was made like this before.
  if (kind === "update" && me.compose)
    throw new Error(
      `Loge runs under Compose (project ${me.compose.project}, service ${me.compose.service}). Set the image to ` +
        `${to.image} in your Compose file, then bring the project up again. The services follow by themselves`,
    );
  const cur = readPlan(dataDir);
  if (swapping() || (cur && (cur.status === "swapping" || cur.status === "applying")))
    throw new Error("an update is already in progress");
  const backup = kind === "update" ? backupName(versions.loge) : (to.backup ?? "");
  const unfinished = halfRolledBack(dataDir, cur);
  if (kind === "update" && unfinished)
    throw new Error("a rollback was cut short; restart Loge or roll back again first");
  // names and sizes now, for a quick answer; the helper reads the contents before it stops anything
  if (kind === "rollback") await checkCopy(join(updDir(dataDir), backup), true);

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
    else if (!unfinished) {
      const vols = copiedVolumesOf(join(updDir(dataDir), backup));
      await updateSpaceCheck(docker, dataDir, [], undefined, log, vols);
    }

    // This image under its version, so a rollback finds it even when it was started as :latest.
    const ref = parseRef(process.env.LOGE_IMAGE ?? me.image);
    const fromImage = `${repoOf(ref)}:${versions.loge}`;
    await docker.tag(me.imageId, repoOf(ref), versions.loge);
    await pullOwn(docker, dataDir, to.image);

    for (const n of [`${me.name}-updater`, `${me.name}-previous`]) {
      const x = await docker.inspect(n);
      if (x && !x.State.Running) await docker.remove(x.Id);
      else if (x) throw new Error(`container ${n} is running; an update seems to be in progress`);
    }
    // not to be taken for this one's; but after a rollback cut short it holds the only copy of the newer data
    if (!unfinished) await dropCopy(nowDir(dataDir));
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
      ...(unfinished ? { stopped: cur?.stopped } : {}),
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
          ...mountsWithData(me.raw, dataDir),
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

/** Older backups go when a new update starts; only the newest one is kept. */
export async function dropOldBackups(dataDir: string, keep: string): Promise<void> {
  for (const e of await fs.readdir(updDir(dataDir), { withFileTypes: true }))
    if (e.isDirectory() && e.name !== keep)
      await fs.rm(join(updDir(dataDir), e.name), { recursive: true, force: true });
}

/**
 * Before a rollback replaces anything: a copy of the settings and of the volumes it will replace. It counts once it is
 * complete, and is the way back to exactly this state: a newer image must not start on the older data.
 */
async function saveNow(dataDir: string, vols: string[], copies: VolumeCopies, stop: (v: string) => Promise<void>) {
  const part = `${NOW}.part`;
  await backupData(dataDir, join(updDir(dataDir), part));
  for (const v of vols) await stop(v);
  if (vols.length) await copies.save(part, vols);
  await fs.rename(join(updDir(dataDir), part), nowDir(dataDir));
  syncDir(updDir(dataDir));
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
async function helperLock(dataDir: string, ms: number): Promise<RunLock> {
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
  const before = plan.kind === "update" ? backupDir : nowDir(dataDir);

  let lock: RunLock | undefined;
  let renamed = false;
  let id: string | undefined;
  let touched = false; // the settings may no longer be what `before` holds
  const emptied = new Set<string>(); // volumes that hold older data, or a part of it
  const copies = new VolumeCopies(docker, dataSource ?? "", dataDir, log);
  const stop = (v: string) =>
    copies.free(v, (ct) => {
      plan.stopped = [...(plan.stopped ?? []), ct];
      writePlan(dataDir, plan);
    });

  /** Everything back as it was. One step that fails must not keep the old controller from starting. */
  const undo = async (why: string): Promise<number> => {
    const left: string[] = [];
    const attempt = async (what: string, fn: () => unknown) => {
      try {
        await fn();
        return true;
      } catch (e) {
        console.error(`${what}: ${(e as Error).message}`);
        left.push(`${what} failed: ${(e as Error).message}`);
        return false;
      }
    };
    if (id) {
      const created = id;
      for (const l of (await docker.logs(created, 10).catch(() => "")).trim().split("\n").filter(Boolean))
        await attempt("log", () => log(`  | ${l}`));
      await attempt("removing the new container", () => docker.remove(created));
    }
    const back = await attempt("putting everything back", async () => {
      if (touched) await restoreData(dataDir, before);
      for (const v of emptied) {
        await copies.free(v);
        await copies.restore(NOW, v);
      }
      // before a service runs again: from then on this copy is the older one
      // (a failed update keeps the backup of the last good one, so that can still be rolled back)
      await dropCopy(before);
      await dropCopy(`${before}.part`);
    });
    if (renamed) await attempt("renaming the old container", () => docker.rename(old.Id, plan.container));
    if (back) {
      for (const ct of plan.stopped ?? []) await attempt("starting a service again", () => docker.start(ct));
      const detail = [why, `Loge ${plan.from} runs again`, ...left].join("; ");
      await attempt("saving the result", () => finishPlan(dataDir, plan, "failed", detail));
    }
    // otherwise the plan stays open: the old controller tries again when it starts, before it reads the settings
    lock?.release();
    const lost = await startAgain(docker, old.Id, endpointsOf(old));
    if (lost.length) {
      console.error(lost.join("; "));
      plan.detail = `${plan.detail ?? why}; it is no longer connected to ${lost.join("; ")}`;
      if (back) amendPlan(dataDir, plan);
    }
    return 1;
  };

  let vols: string[] = [];
  if (plan.kind === "rollback")
    try {
      if (!dataSource) throw new Error(`nothing is mounted at ${dataDir}`);
      vols = Object.keys((await checkCopy(backupDir)).volumes);
      if (hasManifest(before)) {
        // from a rollback that was cut short: what is in place now is a mix, this copy is what to go back to
        for (const v of Object.keys((await checkCopy(before)).volumes)) emptied.add(v);
        touched = true;
      }
      if (vols.length) await copies.ready();
    } catch (e) {
      // the controller still runs, and lets go of its lock once this helper is gone
      finishPlan(dataDir, plan, "failed", `${(e as Error).message}; nothing was changed`);
      return 1;
    }
  try {
    log(`stop ${plan.container} (Loge ${plan.from})`);
    await docker.stop(old.Id);
    lock = await helperLock(dataDir, lockMs);
    if (plan.kind === "update") {
      await backupData(dataDir, backupDir);
      log(`settings copied to update/${plan.backup}`);
    } else {
      if (touched) for (const v of vols) await stop(v);
      else await saveNow(dataDir, vols, copies, stop);
      log("settings and volumes of now copied to update/now");
      lock.check();
      touched = true;
      await restoreData(dataDir, backupDir);
      log(`settings from update/${plan.backup} restored`);
      for (const v of vols) {
        lock.check();
        emptied.add(v);
        await copies.restore(plan.backup, v);
      }
    }
    lock.check();
  } catch (e) {
    return undo((e as Error).message);
  }

  try {
    await docker.rename(old.Id, `${plan.container}-previous`);
    renamed = true;
    const like = { ...old, HostConfig: { ...old.HostConfig, ...mountsWithData(old, dataDir) } };
    id = (
      await docker.call<{ Id: string }>(
        "POST",
        `/containers/create?name=${encodeURIComponent(plan.container)}`,
        likeSpec(like, oldImage, plan.toImage),
      )
    ).Id;
    // before the start: its panel must be reachable by the same names and addresses from the first moment on
    for (const e of endpointsOf(old).slice(1)) await connect(docker, id, e);
    touched = true; // it may change the settings from its first second on
    await docker.start(id);
    log(`Loge ${plan.to} started (${plan.toImage}), waiting for its panel`);
    await waitPanel(docker, id, `http://${plan.container}:${port}/api/state`, plan.to, timeoutMs);
  } catch (e) {
    return undo(`Loge ${plan.to} did not start (${(e as Error).message})`);
  }
  // From here on the new controller is in charge: what fails now only leaves something lying around.
  await docker.remove(old.Id).catch((e: Error) => console.error(`removing the old container: ${e.message}`));
  try {
    if (plan.kind === "update") await dropOldBackups(dataDir, plan.backup);
    else await dropCopy(before);
  } catch (e) {
    console.error(`removing old copies: ${(e as Error).message}`);
  }
  // The plan first, then the lock: an Apply of any process that gets the lock must find the backup to copy into. An older
  // release may not wait for the lock, but it needs no copies: there the lock goes first.
  if (plan.kind === "rollback") lock.release();
  plan.status = "applying";
  plan.swapped = true;
  log(`panel of Loge ${plan.to} is up; it now brings the services to its versions`);
  lock.release();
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

export const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(bytes < 10 * 2 ** 30 ? 1 : 0)} GB`;
/** Kept free on top of the copies, for state.json, panel.db and the logs written meanwhile. */
const SPARE = 2 ** 30;

interface DiskUsage {
  Volumes?: { Name: string; Labels?: Record<string, string> | null; UsageData?: { Size: number } | null }[] | null;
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
  /** before a rollback: these volumes instead of those of the changed services */
  only?: string[],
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
      if (!svc || !(only || keys.has(svc) || refs.has(c.Image))) continue;
      const vols = copiedVolumes((c.Mounts ?? []).filter((m) => m.Type === "volume").map((m) => m.Name ?? "")).filter(
        (v) => !only || only.includes(v),
      );
      for (const v of vols) {
        if (counted.has(v)) continue;
        const n = size.get(v) ?? -1;
        if (n < 0) throw new Error(`no size for volume ${v}`);
        counted.add(v);
        volumes += n;
      }
      if (vols.length) services.add(svc);
    }
    // and the data of a service whose container is missing
    for (const v of df.Volumes ?? []) {
      const svc = v.Labels?.["loge.service"];
      if (!svc || counted.has(v.Name) || !copiedVolumes([v.Name]).length) continue;
      if (!(only ? only.includes(v.Name) : keys.has(svc))) continue;
      volumes += Math.max(0, v.UsageData?.Size ?? 0);
      services.add(svc);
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
    `The ${only ? "rollback" : "update"} copies ${gb(needed)} (${what}) to ${join(dataDir, "update")} first, but only ${gb(free)} are free there. Free some space and try again.`,
  );
}

/**
 * Before a container gets a new image after an update: stop it and copy its named volumes. All of a service's volumes or
 * none; when it fails, the service runs on with its old image and the step fails with the reason. A service can also have
 * data and no container (`id` undefined): an Apply before the update removed it and could not create the next one.
 */
export function snapshotter(
  docker: Docker,
  dataSource: string,
  dataDir: string,
  backup: string,
  log: (m: string) => void,
): (svc: Service, containerId?: string) => Promise<void> {
  const copies = new VolumeCopies(docker, dataSource, dataDir, log);
  return async (svc, id) => {
    const all = copiedVolumes(volumesOf(svc));
    if (!all.length) return;
    // one that is there is from before the first new image; copying again could save what a new version changed
    const there = (await checkCopy(join(updDir(dataDir), backup), true)).volumes;
    const missing = all.filter((v) => !there[v]);
    // without a container only what holds data: a service that is new in this release has nothing to go back to
    const vols = id ? missing : await withData(docker, missing);
    if (!vols.length) return;
    await copies.ready();
    try {
      if (id) await docker.stop(id);
      log(`copy ${vols.join(", ")} before ${svc.id} gets its new image`);
      await copies.save(backup, vols);
    } catch (e) {
      if (id) await docker.start(id).catch((x: Error) => log(`${svc.id} could not be started again: ${x.message}`));
      throw e;
    }
  };
}

/**
 * The copies for any Apply after an update, not only the one right after the swap: a service whose image could not be
 * pulled then gets it later, and "Roll back" must still find its data. Undefined when there is nothing to roll back to.
 * Ask under the run lock: before it, the update may not have got this far.
 */
export async function updateSnapshot(
  docker: Docker,
  dataDir: string,
  log: (m: string) => void,
  whoami: (docker: Docker, dataDir: string) => Promise<{ dataSource?: string } | undefined> = self,
): Promise<ReturnType<typeof snapshotter> | undefined> {
  const plan = readPlan(dataDir);
  const going = plan?.status === "applying" && plan.kind === "update" && plan.to === versions.loge;
  // not finished: without its copy (a full disk, a run lock that was taken) no service may get another image
  const external = plan?.external && plan.to === versions.loge && plan.status !== "done";
  if (external) {
    const copy = join(updDir(dataDir), plan.backup);
    if (!hasManifest(copy)) await backupData(dataDir, copy);
  } else if (going) await sealCopy(dataDir, join(updDir(dataDir), plan.backup));
  const backup = going || external ? plan.backup : lastUpdate(dataDir)?.backup;
  if (!backup) return undefined;
  const source = (await whoami(docker, dataDir))?.dataSource;
  if (source) return snapshotter(docker, source, dataDir, backup, log);
  return async (svc, id) => {
    const vols = copiedVolumes(volumesOf(svc));
    if (id ? vols.length : (await withData(docker, vols)).length)
      throw new Error("its data cannot be copied from here; run Apply in Loge's container");
  };
}

// ------------------------------------------------------------------ new controller side: finish after the swap

/**
 * At start, before anything reads /data: when the helper that was to replace this release died, or could not put things
 * back itself, the settings and volumes go back to what they were. Waits for a helper that is still at work. Throws only
 * when the settings are not back: Loge must not start on half of them.
 */
export async function recoverSwap(
  docker: Docker,
  dataDir: string,
  everyMs = 2000,
  whoami: (docker: Docker, dataDir: string) => Promise<{ dataSource?: string } | undefined> = self,
): Promise<void> {
  let plan = readPlan(dataDir);
  while (plan?.status === "swapping" && plan.to !== versions.loge && (await helperRuns(docker, plan))) {
    await wait(everyMs);
    plan = readPlan(dataDir);
  }
  if (!plan || plan.from !== versions.loge || plan.to === versions.loge) return;
  if (plan.status !== "swapping" && !halfRolledBack(dataDir, plan)) return;
  const lock = await helperLock(dataDir, 10_000);
  try {
    const before = plan.kind === "rollback" ? nowDir(dataDir) : join(updDir(dataDir), plan.backup);
    let left = "";
    if (hasManifest(before)) {
      await checkCopy(before);
      await restoreData(dataDir, before);
      console.log(`update: a ${plan.kind} was cut short; the settings are back to how they were before it`);
      try {
        const vols = copiedVolumesOf(before);
        const source = (await whoami(docker, dataDir))?.dataSource;
        if (vols.length && !source) throw new Error(`nothing is mounted at ${dataDir}`);
        const copies = new VolumeCopies(docker, source ?? "", dataDir, console.log);
        if (vols.length) await copies.ready();
        for (const v of vols) {
          await copies.free(v);
          await copies.restore(NOW, v);
        }
      } catch (e) {
        // the copy stays, and `applyProblem` keeps the newer images off the older data
        const why = `the data of the services could not be put back (${(e as Error).message}); restart Loge or roll back again`;
        return finishPlan(dataDir, plan, "failed", `the rollback stopped half-way; ${why}`);
      }
    }
    // before a service runs again: from then on this copy is the older one
    await dropCopy(before);
    await dropCopy(`${before}.part`);
    for (const ct of plan.stopped ?? [])
      await docker.start(ct).catch((e: Error) => {
        left = `; a service did not start again (${e.message}), press Apply`;
      });
    finishPlan(
      dataDir,
      plan,
      "failed",
      `the ${plan.kind} stopped half-way; Loge ${plan.from} runs on as before${left}`,
    );
  } finally {
    lock.release();
  }
}

/**
 * At start: if a swap brought this controller in, wait for the helper's go and report back; the caller then runs Apply.
 * Returns the plan to finish with an Apply run, or undefined. A plan whose helper died is finished or closed here.
 */
export async function pendingPlan(docker: Docker, dataDir: string, everyMs = 2000): Promise<Plan | undefined> {
  for (;;) {
    let plan = readPlan(dataDir);
    if (!plan || plan.done) return undefined;
    if (plan.status === "swapping" && !(await helperRuns(docker, plan))) {
      plan = readPlan(dataDir); // the helper's last word may have come just now
      if (plan?.status !== "swapping") continue;
      dropDeadLock(dataDir, SWAP_OWNERS);
      if (plan.to !== versions.loge) {
        // We are the old controller: the helper died before the new one was there.
        finishPlan(dataDir, plan, "failed", `the update stopped half-way; Loge ${plan.from} kept running`);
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
      if (plan.kind === "update" && !plan.external)
        await sealCopy(dataDir, join(updDir(dataDir), plan.backup)).catch((e: Error) =>
          console.error(`update: no way back: ${e.message}`),
        );
      writePlan(dataDir, plan);
      return plan;
    }
    if (plan.status !== "swapping") return undefined;
    await wait(everyMs);
  }
}

/** What the helper would have removed: the old controller (never one that runs) and the copies nobody needs now. */
async function cleanAfterHelper(docker: Docker, dataDir: string, plan: Plan): Promise<void> {
  try {
    if (plan.kind === "update") await dropOldBackups(dataDir, plan.backup);
    else await dropCopy(nowDir(dataDir));
    const x = await docker.inspect(`${plan.container}-previous`);
    if (x && !x.State.Running) await docker.remove(x.Id);
  } catch (e) {
    console.error(`update: cleaning up after the helper: ${(e as Error).message}`);
  }
}
