// Updates: which Loge releases exist (the X.Y.Z tags of Loge's own image), the swap to another release through a
// short-lived helper container, the backup it takes first, and the rollback from that backup. See docs/updates.md.
import {
  cpSync,
  existsSync,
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
import { writeDurable } from "./fsutil.ts";
import { http } from "./http.ts";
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

/** The release the last update came from, while its backup exists. Failed attempts changed nothing and are skipped. */
export function rollbackTarget(dataDir: string): RollbackTarget | undefined {
  const last = history(dataDir).find((h) => h.status === "done");
  if (last?.kind !== "update" || last.to !== versions.loge) return undefined;
  if (!existsSync(join(updDir(dataDir), last.backup, "data"))) return undefined;
  return { version: last.from, image: last.fromImage, since: last.done ?? last.at, backup: last.backup };
}

let swapSince = 0;
/** True from "Update" until the helper stops this controller (or 10 min, if the helper died early). */
export const swapping = () => Date.now() - swapSince < 10 * 60_000;

// ------------------------------------------------------------------ controller side: start the helper

export async function startSwap(
  docker: Docker,
  dataDir: string,
  kind: Plan["kind"],
  to: { version: string; image: string; backup?: string; changes?: Change[] },
  log: (m: string) => void = console.log,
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
  const plan: Plan = {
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
  const helper = await docker.call<{ Id: string }>(
    "POST",
    `/containers/create?name=${encodeURIComponent(`${me.name}-updater`)}`,
    {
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
    },
  );
  swapSince = Date.now();
  await docker.start(helper.Id);
  return plan;
}

// ------------------------------------------------------------------ helper side: `loge swap`

/**
 * Not part of the copy of /data, and left alone by a restore: the copies themselves, and the bundles of `loge export`
 * (src/backup.ts), which a rollback must not delete.
 */
const KEPT = new Set(["update", "backup"]);

export function backupData(dataDir: string, to: string): void {
  rmSync(to, { recursive: true, force: true });
  for (const e of readdirSync(dataDir))
    if (!KEPT.has(e)) cpSync(join(dataDir, e), join(to, "data", e), { recursive: true, preserveTimestamps: true });
}

export function restoreData(dataDir: string, from: string): void {
  const src = join(from, "data");
  if (!existsSync(src)) throw new Error(`no backup at ${src}`);
  for (const e of readdirSync(dataDir)) if (!KEPT.has(e)) rmSync(join(dataDir, e), { recursive: true, force: true });
  for (const e of readdirSync(src))
    cpSync(join(src, e), join(dataDir, e), { recursive: true, preserveTimestamps: true });
}

/** Older backups go when a new update starts; only the newest one is kept. */
function dropOldBackups(dataDir: string, keep: string): void {
  for (const e of readdirSync(updDir(dataDir), { withFileTypes: true }))
    if (e.isDirectory() && e.name !== keep) rmSync(join(updDir(dataDir), e.name), { recursive: true, force: true });
}

/** Volumes copied before an update go back in place; the containers using them are stopped first. */
async function restoreVolumes(
  docker: Docker,
  dataSource: string,
  dataDir: string,
  backup: string,
  log: (m: string) => void,
): Promise<void> {
  const dir = join(updDir(dataDir), backup, "volumes");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".tar")) : [];
  if (!files.length) return;
  const helper = versions.images.helper as string;
  await ensureImage(docker, helper, log);
  for (const f of files) {
    const vol = f.slice(0, -4);
    const users = await docker.call<ContainerSummary[]>(
      "GET",
      `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ volume: [vol] }))}`,
    );
    for (const c of users) if (c.State === "running") await docker.stop(c.Id);
    log(`restore volume ${vol}`);
    const r = await docker.runOnce(
      helper,
      ["sh", "-c", `rm -rf /v/..?* /v/.[!.]* /v/* && tar -xf /b/update/${backup}/volumes/${f} -C /v`],
      [`${vol}:/v`, `${dataSource}:/b:ro`],
      undefined,
      undefined,
      3600_000,
    );
    if (r.code !== 0) throw new Error(`restore ${vol}: ${r.output.trim()}`);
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

/** Run by the helper container: replace the controller with the planned image, or put the old one back. */
export async function swap(docker: Docker, dataDir: string, timeoutMs = 180_000): Promise<number> {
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
  await wait(3000); // the panel answers the request that started us
  const old = await docker.call<Inspect>("GET", `/containers/${encodeURIComponent(plan.container)}/json`);
  const oldImage = (await docker.call<{ Config: ImageConfig }>("GET", `/images/${old.Image}/json`)).Config;
  const data = old.Mounts.find((m) => m.Destination.replace(/\/+$/, "") === dataDir.replace(/\/+$/, ""));
  const dataSource = data ? (data.Type === "volume" ? data.Name : data.Source) : undefined;
  const port = (old.Config.Env ?? []).find((e) => e.startsWith("LOGE_PORT="))?.slice(10) || "8080";
  const backupDir = join(updDir(dataDir), plan.backup);

  log(`stop ${plan.container} (Loge ${plan.from})`);
  await docker.stop(old.Id);
  try {
    if (plan.kind === "update") {
      backupData(dataDir, backupDir);
      log(`settings copied to update/${plan.backup}`);
    } else {
      if (!dataSource) throw new Error(`nothing is mounted at ${dataDir}`);
      restoreData(dataDir, backupDir);
      log(`settings from update/${plan.backup} restored`);
      await restoreVolumes(docker, dataSource, dataDir, plan.backup, log);
    }
  } catch (e) {
    if (plan.kind === "update") rmSync(backupDir, { recursive: true, force: true });
    await docker.start(old.Id);
    finishPlan(dataDir, plan, "failed", `${(e as Error).message}; Loge ${plan.from} runs again`);
    return 1;
  }

  await docker.rename(old.Id, `${plan.container}-previous`);
  let id: string | undefined;
  try {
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
    const msg = (e as Error).message;
    log(`Loge ${plan.to} did not come up: ${msg}`);
    if (id) {
      for (const l of (await docker.logs(id, 10).catch(() => "")).trim().split("\n").filter(Boolean)) log(`  | ${l}`);
      await docker.remove(id);
    }
    if (plan.kind === "update") {
      restoreData(dataDir, backupDir);
      // a failed attempt keeps the backup of the last good update, so that one can still be rolled back
      rmSync(backupDir, { recursive: true, force: true });
    }
    await docker.rename(old.Id, plan.container);
    finishPlan(dataDir, plan, "failed", `Loge ${plan.to} did not start (${msg}); Loge ${plan.from} runs again`);
    await docker.start(old.Id);
    return 1;
  }
  await docker.remove(old.Id);
  if (plan.kind === "update") dropOldBackups(dataDir, plan.backup);
  plan.status = "applying";
  log(`panel of Loge ${plan.to} is up; it now brings the services to its versions`);
  return 0;
}

// ------------------------------------------------------------------ new controller side: finish after the swap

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

/** Before a container gets a new image during the post-update run: stop it and copy its named volumes. */
export function snapshotter(
  docker: Docker,
  dataSource: string,
  dataDir: string,
  backup: string,
  log: (m: string) => void,
): (svc: Service, containerId: string) => Promise<void> {
  return async (svc, id) => {
    const vols = copiedVolumes(volumesOf(svc));
    if (!vols.length) return;
    await docker.stop(id);
    const helper = versions.images.helper as string;
    await ensureImage(docker, helper, log);
    mkdirSync(join(updDir(dataDir), backup, "volumes"), { recursive: true });
    for (const v of vols) {
      log(`copy volume ${v} before ${svc.id} gets its new image`);
      const r = await docker.runOnce(
        helper,
        ["tar", "-cf", `/b/update/${backup}/volumes/${v}.tar`, "-C", "/v", "."],
        [`${v}:/v:ro`, `${dataSource}:/b`],
        undefined,
        undefined,
        3600_000,
      );
      if (r.code !== 0) throw new Error(`copy ${v}: ${r.output.trim()}`);
    }
  };
}

/**
 * At start: if a swap brought this controller in, wait for the helper's go and report back; the caller then runs Apply.
 * Returns the plan to finish with an Apply run, or undefined.
 */
export async function pendingPlan(docker: Docker, dataDir: string): Promise<Plan | undefined> {
  for (let i = 0; i < 150; i++) {
    const plan = readPlan(dataDir);
    if (!plan || plan.done) return undefined;
    if (plan.status === "applying") return plan.to === versions.loge ? plan : undefined;
    if (plan.status !== "swapping") return undefined;
    if (plan.to !== versions.loge) {
      // We are the old controller. Is a helper still at work? If not, it died before stopping us.
      const h = await docker.inspect(`${plan.container}-updater`).catch(() => undefined);
      if (!h?.State.Running) {
        finishPlan(dataDir, plan, "failed", `the update stopped half-way; Loge ${plan.from} kept running`);
        return undefined;
      }
    }
    await wait(2000);
  }
  return undefined;
}
