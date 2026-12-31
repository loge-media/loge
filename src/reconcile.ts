// Bring containers to the desired state: network, storage folders, images, containers (recreate only on spec change), health.
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { PANEL_ALIAS } from "./access.ts";
import { containerSpec, NETWORK, type Service, specHash, versions, volumesOf } from "./catalog.ts";
import { type Ctx, type StepResult, WARNING } from "./ctx.ts";
import { DISCOVERY } from "./discovery.ts";
import { type ContainerSummary, type Docker, onSynology } from "./docker.ts";
import { noteLeftOut, setAside, settleAside, staysUp, takeBack, takenPorts } from "./front-door.ts";
import { http, StopWaiting, until } from "./http.ts";
import { pullOwn } from "./images.ts";
import { LockLostError } from "./lock.ts";
import { hasNoted, keepNetworks, offOwnNetwork, startOnNetworks } from "./networks.ts";
import { META } from "./plugins/meta.ts";
import { busyPort, outgoing } from "./ports.ts";
import { PullProgress } from "./progress.ts";
import { logCleaner } from "./scrub.ts";
import {
  blindContainers,
  checkStorage,
  dropStaleNasVolumes,
  ensureImage as ensureImageOf,
  FOLDERS_KEY,
  type Folders,
  missingFolder,
  STORAGE_KNOWN_KEY,
  sharedRootWarning,
  storageKey,
} from "./storage.ts";

const LABELS = { "loge.managed": "true" };

/** If the controller itself runs in a container, attach it to the loge network so it reaches services by name. */
export async function attachSelf(ctx: Pick<Ctx, "docker">): Promise<boolean> {
  if (!existsSync("/.dockerenv")) return false;
  const self = selfId();
  await ctx.docker.ensureNetwork(NETWORK, LABELS);
  const info = await ctx.docker.call<{ NetworkSettings: { Networks: Record<string, unknown> } }>(
    "GET",
    `/containers/${self}/json`,
  );
  if (!info.NetworkSettings.Networks[NETWORK]) {
    await ctx.docker.call("POST", `/networks/${NETWORK}/connect`, {
      Container: self,
      EndpointConfig: { Aliases: [PANEL_ALIAS] },
    });
  }
  return true;
}

export function selfId(): string {
  try {
    const m = readFileSync("/proc/self/mountinfo", "utf8").match(/\/containers\/([0-9a-f]{64})\//);
    if (m?.[1]) return m[1];
  } catch {}
  return hostname();
}

export async function prepareStorage(ctx: Ctx): Promise<StepResult> {
  const known = ctx.store.get<Partial<Folders>>(FOLDERS_KEY);
  const r = await checkStorage(ctx.docker, ctx.config, ctx.log, { known });
  if (!r.ok)
    return { service: "storage", step: r.gone ? "media folder" : "write test", status: "failed", detail: r.error };
  // said once, in the first run on this storage; afterwards what is in the folders is also Loge's own
  const warn = sharedRootWarning(ctx.config, r, ctx.store.get<string>(STORAGE_KNOWN_KEY));
  const key = storageKey(ctx.config);
  if (key && ctx.store.get<string>(STORAGE_KNOWN_KEY) !== key) ctx.store.set(STORAGE_KNOWN_KEY, key);
  if (r.folders && JSON.stringify(r.folders) !== JSON.stringify(known)) ctx.store.set(FOLDERS_KEY, r.folders);
  const emptied =
    known?.files && known.media === r.folders?.media && !r.folders?.files
      ? `there are no files in ${known.media} any more. If you did not delete them, its disk is not mounted, or another one is`
      : undefined;
  const warnings = [warn, emptied].filter((w) => w !== undefined);
  for (const w of warnings) ctx.log(`warning: ${w}`);
  const detail = r.lines.map((l) => l.text).join("; ");
  return {
    service: "storage",
    step: "folders",
    status: "ok",
    detail: warnings.length ? `${WARNING}${warnings.join("; ")} (${detail})` : detail,
  };
}

/** Containers that started before the disk was mounted start again, or they never see it. `ids`: those of this run. */
export async function reopenStorage(ctx: Ctx, ids: ReadonlyMap<string, string>): Promise<StepResult[]> {
  const out: StepResult[] = [];
  for (const service of await blindContainers(ctx.docker, ctx.config, ids)) {
    ctx.lockCheck?.();
    const why = "it had started before the media folder's disk was mounted and saw an empty folder";
    ctx.log(`${service}: restart, ${why}`);
    try {
      await ctx.docker.restart(ids.get(service) as string);
      out.push({ service, step: "storage", status: "done", detail: `restarted: ${why}` });
    } catch (e) {
      out.push({ service, step: "storage", status: "failed", detail: `${why}. Restart: ${(e as Error).message}` });
    }
  }
  return out;
}

const ensureImage = (ctx: Ctx, ref: string) => ensureImageOf(ctx.docker, ref, ctx.log);

export interface Reconciled {
  results: StepResult[];
  ids: Map<string, string>;
}

/** What Apply does to the container of a service that loge.yaml asks for. */
export type Change = "unchanged" | "connect" | "start" | "recreate" | "create";

export interface Planned {
  hash: string;
  /** the container there is now */
  cur?: ContainerSummary;
  change: Change;
  /** it is made anew only because it is not on Loge's network, not for its settings */
  offNetwork?: true;
}

/**
 * The one decision about a container, for Apply (`reconcile`) and its preview (src/preview.ts). It only looks.
 * `noted`: an earlier run left networks for this service that its container may not have yet.
 */
export function planContainer(
  svc: Service,
  existing: ContainerSummary[],
  noted: (id: string) => boolean = () => false,
): Planned {
  const hash = specHash(svc);
  const cur = existing.find((c) => c.Names.includes(`/loge-${svc.id}`));
  const same = cur?.Labels["loge.spec-hash"] === hash;
  const offNetwork = !!cur && same && !svc.hostNetwork && offOwnNetwork(cur);
  const change = (): Change => {
    if (!cur) return "create";
    if (!same || offNetwork) return "recreate";
    if (cur.State !== "running") return "start";
    return noted(svc.id) ? "connect" : "unchanged";
  };
  return { hash, cur, change: change(), ...(offNetwork ? { offNetwork } : {}) };
}

/**
 * Containers labelled by Loge that are no longer wanted (plugin turned off) are stopped, never deleted with data. One
 * that keeps crashing is "restarting" between its tries, and its restart policy would bring it back: stopped too.
 * The search at home (`loge-discovery`) has no data, so nothing is kept: removed. For Apply and its preview, as above.
 */
export function planOff(
  wanted: Service[],
  existing: ContainerSummary[],
): { service: string; cur: ContainerSummary; stop: boolean; remove: boolean }[] {
  return existing.flatMap((cur) => {
    const service = cur.Labels["loge.service"];
    if (!service || wanted.some((w) => w.id === service)) return [];
    const [stop, remove] = [STOPPABLE.has(cur.State), service === DISCOVERY];
    return stop || remove ? [{ service, cur, stop, remove }] : [];
  });
}

/** state.json: the image a service last ran on. Tells, when its container is missing, whether its data gets a new one. */
const imageKey = (id: string) => `image.${id}`;

export async function reconcile(
  ctx: Ctx,
  wanted: Service[],
  preseed: (svc: Service, id: string) => Promise<void>,
  /**
   * called before a container is recreated on another image (update: copy its volumes first), and before one is created
   * where there is none: its volumes may hold data from a container that an earlier run removed
   */
  beforeImageChange?: (svc: Service, id?: string) => Promise<void>,
): Promise<Reconciled> {
  const results: StepResult[] = [];
  const ids = new Map<string, string>();
  // a lost run lock ends the run; what was done so far goes with it into the result
  const lockCheck = () => {
    try {
      ctx.lockCheck?.();
    } catch (e) {
      if (e instanceof LockLostError) e.done.push(...results);
      throw e;
    }
  };
  await ctx.docker.ensureNetwork(NETWORK, LABELS);

  // Pull in parallel, everything else in order.
  const progress = ctx.progress && new PullProgress(ctx.progress);
  const pulls = await Promise.allSettled(
    wanted.map((s) => pullOwn(ctx.docker, ctx.store.dataDir, s.spec.image, ctx.log, progress)),
  );
  ctx.progress?.({ stage: "containers" });
  /** why the front door cannot be touched: what an interrupted run left could not be put right */
  let unsettled: string | undefined;
  for (const svc of wanted)
    if (svc.front) {
      lockCheck();
      await settleAside(ctx, svc, lockCheck).catch((e) => {
        if (e instanceof LockLostError) throw e;
        unsettled = (e as Error).message;
      });
    }
  const existing = await ctx.docker.listContainers("loge.managed=true");

  /** ports of the front door that Docker refused in this run although nothing was found on them before */
  const refused = new Map<number, string>();
  const queue = [...wanted.entries()];
  for (const [i, asked] of queue) {
    let svc = asked;
    lockCheck();
    const pulled = pulls[i];
    if (pulled?.status === "rejected") {
      results.push(problem(svc, String(pulled.reason?.message ?? pulled.reason)));
      continue;
    }
    const name = `loge-${svc.id}`;
    /** the front door's old container, while the new one has to show that it runs */
    let aside: ContainerSummary | undefined;
    let made: string | undefined;
    /** the services it opens without their port, said once it is settled */
    let doorResults: StepResult[] = [];
    let without: number[] = [];
    try {
      const plan = () => planContainer(svc, existing, (id) => hasNoted(ctx, id));
      if (svc.front) {
        // Everybody comes in here: look for taken ports while the old container still runs.
        if (unsettled)
          throw new Error(`${KEPT} An earlier run was cut short, and it cannot be put right: ${unsettled}`);
        const door = await openPorts(ctx, svc, plan(), wanted, refused);
        lockCheck(); // it may have waited for a port
        doorResults = door.results;
        svc = door.svc;
        without = door.without;
        if (door.stays) {
          results.push(...doorResults);
          ids.set(svc.id, door.stays);
          continue;
        }
      }
      const { hash, cur, change, offNetwork } = plan();
      if (cur && change !== "recreate") {
        // "created" proves the container never started. A crash or failed cleanup can leave it
        // with the right labels but incomplete files. Never reseed a previously running container.
        if (cur.State === "created") await preseed(svc, cur.Id);
        // a running one can still lack a network: an Apply that broke off right after the start
        const noted = hasNoted(ctx, svc.id);
        let lost: string[] = [];
        if (cur.State !== "running" || noted) {
          await keepNetworks(ctx, svc.id, cur);
          lost = await startOnNetworks(ctx, svc.id, cur.Id, cur);
        }
        if (ctx.store.get(imageKey(svc.id)) !== svc.spec.image) ctx.store.set(imageKey(svc.id), svc.spec.image);
        ids.set(svc.id, cur.Id);
        if (svc.front) noteLeftOut(ctx.store, without);
        results.push(...doorResults, {
          service: svc.id,
          step: "container",
          status: cur.State === "created" || noted ? "done" : "ok",
          detail: withLost(cur.State !== "running" ? "started" : noted ? "networks connected" : "unchanged", lost),
        });
        continue;
      }
      const had = cur ? cur.Image : ctx.store.get<string>(imageKey(svc.id));
      if (beforeImageChange && had !== svc.spec.image) {
        await beforeImageChange(svc, cur?.Id);
        try {
          lockCheck(); // the copy of its volumes may have taken long
        } catch (e) {
          // the copy stops the container, and after the lock is gone this run starts nothing: say so
          if (e instanceof LockLostError && cur)
            e.done.push({
              service: svc.id,
              step: "container",
              status: "failed",
              detail:
                "its volumes were copied first, then another run took over the run lock: if the copy stopped it, it stays stopped until you run Apply again",
            });
          throw e;
        }
      }
      if (cur) {
        ctx.log(`recreate ${name} (${offNetwork ? "it was not on Loge's network" : "spec changed"})`);
        await keepNetworks(ctx, svc.id, cur);
        if (svc.front && cur.State !== "created") {
          lockCheck();
          await setAside(ctx.docker, svc, cur);
          aside = cur;
        } else await ctx.docker.remove(cur.Id);
      }
      // NAS volumes come from prepareStorage with their mount options; never create them empty here.
      for (const v of volumesOf(svc).filter((v) => !v.startsWith("loge-nas-")))
        await ctx.docker.ensureVolume(v, { ...LABELS, "loge.service": svc.id });
      if (svc.ownVolumes) await chownVolumes(ctx, svc);
      ctx.store.set(imageKey(svc.id), svc.spec.image);
      if (aside) lockCheck();
      const id = await ctx.docker.create(containerSpec(svc, hash));
      made = id;
      try {
        await preseed(svc, id);
      } catch (e) {
        // Prefer a clean retry. If removal fails the created-state branch above recovers it.
        await ctx.docker.remove(id).catch(() => {});
        throw e;
      }
      if (aside) {
        lockCheck();
        await ctx.docker.stop(aside.Id); // both need the same ports
        lockCheck();
      }
      // A failed start keeps the container for a retry once e.g. a port is free.
      const lost = await startOnNetworks(ctx, svc.id, id);
      if (aside) {
        await staysUp(ctx.docker, id).catch(async (e: Error) => {
          const line = crashLine(logCleaner(ctx.store.dataDir)(await ctx.docker.logs(id, 60).catch(() => "")));
          throw new Error(`${e.message}${line ? ` | log: ${line}` : ""}`);
        });
        lockCheck();
        const old = aside.Id;
        aside = undefined; // from here on the new one is the front door, also when the old one cannot be removed
        await ctx.docker
          .remove(old)
          .catch((e: Error) => ctx.log(`${name} runs; the one before goes with the next Apply: ${e.message}`));
      }
      ids.set(svc.id, id);
      if (svc.front) noteLeftOut(ctx.store, without);
      const detail = withLost(cur ? "recreated" : "created", lost);
      results.push(...doorResults, { service: svc.id, step: "container", status: "done", detail });
    } catch (e) {
      if (e instanceof LockLostError) throw e;
      const msg = (e as Error).message;
      const port = busyPort(msg);
      if (aside) lockCheck(); // whoever has the lock now settles this
      const back = aside && (await reopen(ctx, svc, aside, made));
      if (aside && !back) ids.set(svc.id, aside.Id);
      if (port && !back && svc.front?.sites[port] && !refused.has(port)) {
        // taken after all, or by more than a passing connection: once more without it
        if (!aside && made) await ctx.docker.remove(made).catch(() => {});
        refused.set(port, msg);
        queue.push([i, asked]);
        continue;
      }
      const hint = port ? portHint(msg, await ctx.docker.listContainers().catch(() => [])) : "";
      const synology = !!missingFolder(msg) && (await onSynology(ctx.docker));
      const why = missingFolder(msg, synology) ?? hint + msg;
      results.push(...doorResults);
      results.push(problem(svc, aside ? `${back ?? KEPT} The new container did not start: ${why}` : why));
    }
  }

  lockCheck();
  // NAS volumes of an older share or login, once no container uses them.
  await dropStaleNasVolumes(
    ctx.docker,
    wanted.flatMap((w) => volumesOf(w)),
  );

  for (const { service, cur, stop, remove } of planOff(wanted, existing)) {
    // also one that is removed: stopped first, it can sign off in the home network
    if (stop) {
      await ctx.docker.stop(cur.Id);
      results.push({ service, step: "container", status: "done", detail: "stopped (plugin off)" });
    }
    if (remove) await ctx.docker.remove(cur.Id);
  }
  return { results, ids };
}

const KEPT = "The front door stays as it was before this run: everything that opened then still does.";

/** The front door's new container failed: the one before it opens again. Says so when that fails, too. */
async function reopen(
  ctx: Ctx,
  svc: Service,
  before: ContainerSummary,
  made: string | undefined,
): Promise<string | undefined> {
  try {
    await takeBack(ctx, svc, before, made);
    ctx.store.set(imageKey(svc.id), before.Image);
    await startOnNetworks(ctx, svc.id, before.Id, before);
    ctx.log(`${svc.id}: the new container did not start, the one before it runs again`);
    return undefined;
  } catch (e) {
    return `The front door is closed: the container before this run does not start again either (${(e as Error).message}). Run Apply again.`;
  }
}

/**
 * What the front door can open right now. A port that something else on the host has is left out, and the run fails for
 * the service it is for and for no other. `stays`: the running container, when a port that all need is taken.
 */
async function openPorts(
  ctx: Ctx,
  svc: Service,
  { cur, change }: Planned,
  wanted: Service[],
  refused: ReadonlyMap<number, string>,
): Promise<{ svc: Service; results: StepResult[]; without: number[]; stays?: string }> {
  const open = { svc, results: [], without: [] };
  if (!svc.front || change === "unchanged" || change === "connect") return open;
  // One that only has to be started waits for a passing connection itself (startWhenFree).
  const taken = await takenPorts(ctx, svc, cur, NETWORK, (p) => change !== "start" || !outgoing(p), refused);
  if (!taken.size) return open;
  const all = await ctx.docker.listContainers().catch(() => []);
  const { sites, without } = svc.front;
  const forAll = [...taken].find(([port]) => !sites[port]);
  if (forAll && cur?.State === "running")
    return { svc, results: [problem(svc, `${portHint(forAll[1], all)}${KEPT}`)], without: [], stays: cur.Id };
  const out = [...taken].filter(([port]) => sites[port]);
  const results = out.map(([port, error]): StepResult => {
    const id = sites[port] as string;
    const plugin = wanted.find((w) => w.id === id)?.plugin;
    const meta = Object.entries(META).find(([k]) => k === plugin)?.[1];
    const off = meta?.kind === "optional" ? ` If you do not need it, switch "${meta.title}" off again.` : "";
    return {
      service: id === "panel" ? svc.id : id,
      step: "port",
      status: "failed",
      detail: `${portHint(error, all)}Until then this service does not open on that port; everything else runs.${off}`,
    };
  });
  const ports = out.map(([p]) => p);
  return { svc: ports.length ? without(new Set(ports)) : svc, results, without: ports };
}

/** Says which networks of the user's a container that runs is no longer on. */
const withLost = (what: string, lost: string[]) =>
  lost.length
    ? `${WARNING}${what}, but no longer connected to ${lost.join("; ")}. Connect it again with docker network connect`
    : what;

/** What a container that could not be started means for the run: nothing, when Loge runs without it. */
const problem = (svc: Service, why: string): StepResult =>
  svc.optional
    ? { service: svc.id, step: "container", status: "ok", detail: `${WARNING}not running: ${why}` }
    : { service: svc.id, step: "container", status: "failed", detail: why };

/** States of a container that is up, or will be again by its restart policy. */
const STOPPABLE = new Set(["running", "restarting"]);

/** The running container that publishes this host port, if one does. */
export function portOwner(port: number, containers: ContainerSummary[]): ContainerSummary | undefined {
  return containers.find((c) => c.State === "running" && c.Ports?.some((p) => p.PublicPort === port));
}

/** A taken host port in words: which running container publishes it, or how to find the program on the host. */
export function portHint(error: string, containers: ContainerSummary[]): string {
  const port = busyPort(error);
  if (!port) return "";
  const owner = portOwner(port, containers);
  const who = owner
    ? `container "${(owner.Names[0] ?? owner.Id.slice(0, 12)).replace(/^\//, "")}". Stop that container`
    : // a high port can also be held by a connection, which is not in the list of listening programs
      `a program on the host (find it with: ss -${outgoing(port) ? "tanp" : "ltnp"} 'sport = :${port}'). Stop it`;
  return `Port ${port} on this host is already in use by ${who}, or free the port, then run Apply again. `;
}

/**
 * Everything in the volumes, not only their top folder: after a changed uid the files in them still belong to the old
 * one. Never the user's NAS share, which is mounted as a volume, too.
 */
async function chownVolumes(ctx: Ctx, svc: Service): Promise<void> {
  const vols = volumesOf(svc).filter((v) => !v.startsWith("loge-nas-"));
  if (!vols.length) return;
  const helper = versions.images.helper as string;
  await ensureImage(ctx, helper);
  const res = await ctx.docker.runOnce(
    helper,
    ["chown", "-Rh", svc.ownVolumes as string, ...vols.map((_, i) => `/v${i}`)],
    vols.map((v, i) => `${v}:/v${i}`),
    undefined,
    undefined,
    600_000, // a library's covers can be many files
  );
  if (res.code !== 0) throw new Error(`chown volumes: ${res.output}`);
}

interface ContainerNow {
  State: { Running?: boolean; Status: string; ExitCode?: number; OOMKilled?: boolean };
  RestartCount?: number;
}

/**
 * Why waiting for this container's health is pointless: it has exited (or died), or it was restarted 3 or more
 * times since the wait began. `undefined` while it may still come up.
 */
export function brokenContainer(c: ContainerNow, restartsAtStart: number, lastCode?: number): string | undefined {
  const st = c.State;
  if (st.Status === "exited" || st.Status === "dead") {
    return st.OOMKilled ? "was killed: out of memory" : `exited with code ${st.ExitCode ?? "?"}`;
  }
  const restarts = (c.RestartCount ?? 0) - restartsAtStart;
  return restarts >= 3 ? restarting(restarts, c, lastCode) : undefined;
}

/** Docker sets the exit code back to 0 while the container runs again: then the one seen before it counts. */
function restarting(n: number, c: ContainerNow, lastCode?: number): string {
  const code = c.State.ExitCode || lastCode;
  const why = [`${n} restarts`];
  if (code !== undefined) why.push(`last exit code ${code}`);
  if (c.State.OOMKilled) why.push("out of memory");
  return `keeps restarting (${why.join(", ")})`;
}

/** How a service's container is doing since the watch first looked at it. */
export type Watch = (service: string) => Promise<{
  c?: ContainerNow;
  /** Docker's restarts since the first look; one by Loge itself does not count */
  restarts: number;
  /** see `brokenContainer` */
  why?: string;
  /** like `why`, for one that did not come up in time either: two restarts are enough to say it */
  late?: string;
}>;

export function watchContainers(docker: Pick<Docker, "inspect">): Watch {
  const seen = new Map<string, { first: number; last: number; code?: number }>();
  return async (service) => {
    const c = await docker.inspect(`loge-${service}`).catch(() => undefined);
    const before = seen.get(service);
    // Docker did not answer this once: what is known stays known
    if (!c) return { restarts: before ? before.last - before.first : 0 };
    const count = c.RestartCount ?? 0;
    const s = before ?? { first: count, last: count };
    s.last = count;
    s.first = Math.min(s.first, count); // a restart asked for (Loge's own) sets Docker's count back to 0
    if (c.State.ExitCode) s.code = c.State.ExitCode;
    seen.set(service, s);
    const restarts = count - s.first;
    const why = brokenContainer(c, s.first, s.code);
    return { c, restarts, ...(why ? { why } : {}), ...(restarts > 1 ? { late: restarting(restarts, c, s.code) } : {}) };
  };
}

// Lines of a crash report that say nothing about the cause: stack frames, Node's banner and the fields of its error
// object, the caret under a source line.
const NOISE = [
  /^\s*at\s/,
  /^\s*Node\.js v\d/,
  /^\s*node:[\w/]+:\d+$/,
  /^\s*throw\s/,
  /^\s*\^+\s*$/,
  /^\s*[{}[\]]\s*$/,
  /^\s+\w+: /,
  /^Emitted 'error' event/,
];
const JS_ERROR = /^\s*(?:Uncaught\s+)?(?:[A-Z]\w*)?(?:Error|Exception)\b(?:\s*\[\w+\])?:\s/;
const LEVEL = /\b(?:ERROR|FATAL|CRITICAL|PANIC|fatal|panic|error)\b|permission denied|EACCES|ENOENT|EADDRINUSE/i;

/**
 * The line of a container's last log lines that most likely says why it stopped: a thrown error ("Error: listen
 * EACCES …"), else the last line with an error word, else the last line that is not part of a stack trace. Node ends a
 * crash with "Node.js v24…", which says nothing.
 */
export function crashLine(logs: string): string {
  const lines = logs
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim());
  const telling = lines.filter((l) => !NOISE.some((r) => r.test(l)));
  const pick = telling.findLast((l) => JS_ERROR.test(l)) ?? telling.findLast((l) => LEVEL.test(l)) ?? telling.at(-1);
  return (pick ?? lines.at(-1) ?? "").trim().slice(0, 300);
}

/**
 * Wait until every service with a health path answers 2xx/3xx, and every other one runs (in parallel). A container
 * that has exited or keeps restarting fails at once instead of after the full timeout. One that was restarted meanwhile
 * has to stay up for `steadyMs`: a service can answer each time before it crashes.
 */
export async function waitHealthy(
  ctx: Ctx,
  wanted: Service[],
  ids: Map<string, string>,
  timeoutMs = 300_000,
  everyMs = 2000,
  steadyMs = 10_000,
  watch: Watch = watchContainers(ctx.docker),
): Promise<StepResult[]> {
  return Promise.all(
    wanted
      .filter((s) => ids.has(s.id) && !s.optional)
      .map(async (svc): Promise<StepResult> => {
        const t0 = Date.now();
        let now = await watch(svc.id);
        /** The container as it is now; ends the wait when it has stopped for good or keeps crashing. */
        const container = async () => {
          now = await watch(svc.id);
          if (now.why) throw new StopWaiting(`${svc.id} ${now.why}`);
          return now.c;
        };
        let up: { restarts: number; since: number } | undefined;
        /** Whether it stays up: at once when it was not restarted. */
        const steady = (ok: boolean | undefined) => {
          if (!ok) up = undefined;
          else if (up?.restarts !== now.restarts) up = { restarts: now.restarts, since: Date.now() };
          return !!up && (!now.restarts || Date.now() - up.since >= steadyMs);
        };
        const wait = async (what: string, ms: number, poll: () => Promise<boolean>) => {
          try {
            await until(what, poll, ms, everyMs);
          } catch (e) {
            // it came up in time and only has to show that it stays up: that takes no part of its time to start
            if (!up || e instanceof StopWaiting) throw e;
            await until(what, poll, steadyMs + 2 * everyMs, everyMs);
          }
        };
        try {
          if (!svc.health)
            await wait(`${svc.id} running`, 60_000, async () => {
              const c = await container();
              return steady(c?.State.Running && c.State.Status !== "restarting");
            });
          else {
            const url = ctx.url(svc.id) + svc.health;
            await wait(`${svc.id} health`, timeoutMs, async () => {
              await container();
              const r = await http(url, { timeoutMs: 5000 }).catch((e: unknown) => {
                steady(false);
                throw e;
              });
              return steady(r.status >= 200 && r.status < 400);
            });
          }
          return { service: svc.id, step: "health", status: "ok", detail: `${Math.round((Date.now() - t0) / 1000)} s` };
        } catch (e) {
          const id = ids.get(svc.id);
          // it ends up in the result: on the page, in state.json and in the run's log
          const clean = logCleaner(ctx.store.dataDir);
          const tail = id ? crashLine(clean(await ctx.docker.logs(id, 60).catch(() => ""))) : "";
          return {
            service: svc.id,
            step: "health",
            status: "failed",
            detail: `${e instanceof StopWaiting || !now.late ? (e as Error).message : `${svc.id} ${now.late}`}${tail ? ` | log: ${tail}` : ""}`,
          };
        }
      }),
  );
}
