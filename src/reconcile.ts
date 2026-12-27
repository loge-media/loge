// Bring containers to the desired state: network, storage folders, images, containers (recreate only on spec change), health.
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { PANEL_ALIAS } from "./access.ts";
import { containerSpec, NETWORK, type Service, specHash, versions, volumesOf } from "./catalog.ts";
import { type Ctx, type StepResult, WARNING } from "./ctx.ts";
import { DISCOVERY } from "./discovery.ts";
import { type ContainerSummary, type Docker, onSynology } from "./docker.ts";
import { http, StopWaiting, until } from "./http.ts";
import { pullOwn } from "./images.ts";
import { LockLostError } from "./lock.ts";
import { hasNoted, keepNetworks, offOwnNetwork, startOnNetworks } from "./networks.ts";
import { busyPort, outgoing } from "./ports.ts";
import { logCleaner } from "./scrub.ts";
import {
  checkStorage,
  dropStaleNasVolumes,
  ensureImage as ensureImageOf,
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
  const r = await checkStorage(ctx.docker, ctx.config, ctx.log);
  if (!r.ok) return { service: "storage", step: "write test", status: "failed", detail: r.error };
  // said once, in the first run on this storage; afterwards what is in the folders is also Loge's own
  const warn = sharedRootWarning(ctx.config, r, ctx.store.get<string>(STORAGE_KNOWN_KEY));
  const key = storageKey(ctx.config);
  if (key && ctx.store.get<string>(STORAGE_KNOWN_KEY) !== key) ctx.store.set(STORAGE_KNOWN_KEY, key);
  if (warn) ctx.log(`warning: ${warn}`);
  const detail = r.lines.map((l) => l.text).join("; ");
  return { service: "storage", step: "folders", status: "ok", detail: warn ? `${WARNING}${warn} (${detail})` : detail };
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
  const pulls = await Promise.allSettled(
    wanted.map((s) => pullOwn(ctx.docker, ctx.store.dataDir, s.spec.image, ctx.log)),
  );
  const existing = await ctx.docker.listContainers("loge.managed=true");

  for (const [i, svc] of wanted.entries()) {
    lockCheck();
    const pulled = pulls[i];
    if (pulled?.status === "rejected") {
      results.push(problem(svc, String(pulled.reason?.message ?? pulled.reason)));
      continue;
    }
    const name = `loge-${svc.id}`;
    try {
      const { hash, cur, change, offNetwork } = planContainer(svc, existing, (id) => hasNoted(ctx, id));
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
        results.push({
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
        await ctx.docker.remove(cur.Id);
      }
      // NAS volumes come from prepareStorage with their mount options; never create them empty here.
      for (const v of volumesOf(svc).filter((v) => !v.startsWith("loge-nas-")))
        await ctx.docker.ensureVolume(v, { ...LABELS, "loge.service": svc.id });
      if (svc.ownVolumes) await chownVolumes(ctx, svc);
      ctx.store.set(imageKey(svc.id), svc.spec.image);
      const id = await ctx.docker.create(containerSpec(svc, hash));
      try {
        await preseed(svc, id);
      } catch (e) {
        // Prefer a clean retry. If removal fails the created-state branch above recovers it.
        await ctx.docker.remove(id).catch(() => {});
        throw e;
      }
      // A failed start keeps the container for a retry once e.g. a port is free.
      const lost = await startOnNetworks(ctx, svc.id, id);
      ids.set(svc.id, id);
      const detail = withLost(cur ? "recreated" : "created", lost);
      results.push({ service: svc.id, step: "container", status: "done", detail });
    } catch (e) {
      if (e instanceof LockLostError) throw e;
      const msg = (e as Error).message;
      const hint = busyPort(msg) ? portHint(msg, await ctx.docker.listContainers().catch(() => [])) : "";
      const synology = !!missingFolder(msg) && (await onSynology(ctx.docker));
      results.push(problem(svc, missingFolder(msg, synology) ?? hint + msg));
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
