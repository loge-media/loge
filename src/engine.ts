// One reconcile run: storage, containers, health, wiring. Used by the CLI (`apply`) and the panel.
import { join } from "node:path";
import { addressesResult } from "./addresses.ts";
import { adoptedHealth, type Endpoint, endpoints, endpointUrl, releaseAdopted, resolveAdopted } from "./adopt.ts";
import { NETWORK, type Service, versions } from "./catalog.ts";
import { type Config, hostProblems, isAdopted, LEFT_OUT, RUNS_IN_UTC, timeZoneProblem } from "./config.ts";
import { type Ctx, finishServicePassword, SERVICE_PASSWORD, Secrets, type StepResult, WARNING } from "./ctx.ts";
import { discoveryResult, lookAtHost } from "./discovery.ts";
import { Docker, oldDockerNote } from "./docker.ts";
import { cleanupHelpers } from "./helpers.ts";
import { http, until } from "./http.ts";
import { pruneImages } from "./images.ts";
import { checkRelease, recordRelease } from "./installed.ts";
import { acquireRunLock, LockLostError } from "./lock.ts";
import { ownImageMissing, resolveOwnImage } from "./own-image.ts";
import { preseed, services } from "./plugins/index.ts";
import { releaseServe } from "./plugins/tailnet.ts";
import type { Tell } from "./progress.ts";
import { attachSelf, prepareStorage, reconcile, reopenStorage, waitHealthy, watchContainers } from "./reconcile.ts";
import { Store } from "./secrets.ts";
import { cleanupProbes } from "./storage.ts";
import { applyProblem, checking, gb, lastCheck, rollbackTarget, settlePlan, updateSnapshot } from "./update.ts";
import { oneCause, wire } from "./wire/index.ts";

/** How long a service gets to answer again after a step that needs it has failed. */
const LOOK_AGAIN_MS = 60_000;

export interface RunResult {
  results: StepResult[];
  failed: number;
  changed: number;
  seconds: number;
}

/** A context for talking to the running services without a full run (catalogs, final test). */
export async function makeCtx(dataDir: string, config: Config, log: (m: string) => void): Promise<Ctx> {
  const store = new Store(dataDir);
  const secrets = new Secrets(store, config);
  const docker = new Docker();
  if (config.plugins.includes("player"))
    await Promise.all([resolveOwnImage(docker), lookAtHost(docker)]).catch(() => undefined);
  const wanted = services(config, secrets);
  const inContainer = await attachSelf({ docker }).catch(() => false);
  const ids = new Map<string, string>();
  for (const c of await docker.listContainers("loge.managed=true")) {
    const s = c.Labels["loge.service"];
    if (s) ids.set(s, c.Id);
  }
  // adopted services as the last run found them
  const adopted = new Map(Object.entries(endpoints(store)).filter(([id]) => id in (config.adopt ?? {})));
  for (const [id, e] of adopted) if (e) ids.set(id, e.container);
  return {
    config,
    docker,
    store,
    secrets,
    url: urlOf(wanted, adopted as Map<string, Endpoint>, () => inContainer),
    container: (svc) => ids.get(svc),
    log,
  };
}

/** Base URL of a service for the controller: an adopted one as found, Loge's own by name or host port. */
function urlOf(wanted: Service[], adopted: Map<string, Endpoint>, inContainer: () => boolean) {
  return (svc: string) => {
    const e = adopted.get(svc);
    if (e) return endpointUrl(e, inContainer());
    const s = wanted.find((w) => w.id === svc);
    if (!s?.port) throw new Error(`${svc} has no HTTP port`);
    return inContainer() ? `http://${svc}:${s.port}` : `http://127.0.0.1:${s.hostPort ?? s.port}`;
  };
}

export async function run(
  dataDir: string,
  config: Config,
  log: (m: string) => void,
  skipWire = false,
  /**
   * `cli`: started from an image of its own, which may be another release than the installed one.
   * `record`: saves the result in state.json while the run lock is still held, so that an update or rollback that
   * takes the lock next cannot copy or restore the settings while that write is under way.
   * `progress`: hears what the run is doing now.
   */
  opts: { owner?: string; cli?: boolean; record?: (res: RunResult) => void; progress?: Tell } = {},
): Promise<RunResult> {
  // other processes (CLI apply, a job, another panel) must not change the same containers meanwhile
  const lock = acquireRunLock(dataDir, opts.owner ?? "apply", log);
  try {
    // both under the lock: before it, an update may just be handing over
    const problem = applyProblem(dataDir);
    if (problem) throw new Error(problem);
    const docker = new Docker();
    const store = new Store(dataDir);
    const refuse = opts.cli ? await checkRelease(docker, dataDir, store) : undefined;
    const beforeImageChange = refuse ?? (await updateSnapshot(docker, dataDir, log));
    const { progress } = opts;
    const res = await runLocked(dataDir, config, log, skipWire, { beforeImageChange, lockCheck: lock.check, progress });
    if (refuse && !res.failed) recordRelease(store); // every service is on this release's versions
    // the run that took the lock over settles an update's plan itself
    const lost = res.results.some((r) => r.service === "loge" && r.step === "lock");
    if (!skipWire && !lost) settlePlan(dataDir, res);
    opts.record?.(res);
    if (!skipWire && !lost && !res.failed) await cleanImages(docker, dataDir, store, log);
    return res;
  } finally {
    lock.release();
  }
}

/** The containers loge.yaml asks for, as a run and its preview (src/preview.ts) plan them. Changes nothing itself. */
export async function wantedServices(docker: Docker, config: Config, secrets: Secrets): Promise<Service[]> {
  // the player runs from Loge's own image, which planning needs to know
  if (config.plugins.includes("player")) {
    await resolveOwnImage(docker);
    await lookAtHost(docker).catch(() => undefined);
  }
  return services(config, secrets);
}

/** Everything runs on its present version now: older images may go. Not a step of the run, and never a reason to fail it. */
async function cleanImages(docker: Docker, dataDir: string, store: Store, log: (m: string) => void): Promise<void> {
  if (checking()) return; // it may just have pulled a release nobody knows of yet; the next Apply cleans up
  try {
    const keep = [lastCheck(store)?.latest?.image, rollbackTarget(dataDir)?.image];
    const { removed, bytes } = await pruneImages(docker, dataDir, keep);
    if (!removed.length) return;
    log(
      `removed ${removed.length} old image${removed.length === 1 ? "" : "s"} (up to ${gb(bytes)}): ${removed.join(", ")}`,
    );
  } catch (e) {
    log(`old images stay: ${(e as Error).message}`);
  }
}

async function runLocked(
  dataDir: string,
  config: Config,
  log: (m: string) => void,
  skipWire: boolean,
  opts: {
    beforeImageChange?: (svc: Service, id?: string) => Promise<void>;
    lockCheck?: () => void;
    progress?: Tell;
  },
): Promise<RunResult> {
  const t0 = Date.now();
  const store = new Store(dataDir);
  const secrets = new Secrets(store, config);
  const docker = new Docker();
  await docker.ping();

  // first of all: what is no longer adopted is let go of, before a container of Loge's own is planned with its key
  const released = await releaseAdopted(docker, store, config);
  // the same for Loge's Tailscale Serve entries once loge.yaml no longer has the tailscale section
  released.push(...(await releaseServe(docker, store, config)));
  const wanted = await wantedServices(docker, config, secrets);
  const ids = new Map<string, string>();
  const adopted = new Map<string, Endpoint>();
  let inContainer = false;
  const ctx: Ctx = {
    config,
    docker,
    store,
    secrets,
    url: urlOf(wanted, adopted, () => inContainer),
    container: (svc) => ids.get(svc),
    log,
    lockCheck: opts.lockCheck,
    progress: opts.progress,
  };
  log(`loge ${versions.loge}: plugins ${config.plugins.join(", ")}, mode ${config.mode}`);

  let results: StepResult[] = [...released];
  const noImage = config.plugins.includes("player") ? ownImageMissing() : undefined;
  if (noImage) results.push({ service: "player", step: "container", status: "skipped", detail: noImage });
  // not a failure and nothing Loge changes: a line the result shows (and the panel as a warning)
  const old = oldDockerNote(await docker.info().catch(() => undefined));
  if (old) {
    log(`warning: ${old}`);
    results.push({ service: "docker", step: "version", status: "ok", detail: `${WARNING}${old}` });
  }
  const zone = timeZoneProblem(config.timezone);
  if (zone) {
    const detail = `${WARNING}timezone in loge.yaml: ${zone}. ${RUNS_IN_UTC}`;
    log(detail);
    results.push({ service: "loge", step: "timezone", status: "ok", detail });
  }
  const names = hostProblems(config);
  if (names.length) {
    const detail = `${WARNING}${names.join("; ")}. ${LEFT_OUT}`;
    log(detail);
    results.push({ service: "loge", step: "host names", status: "ok", detail });
  }
  const removed = await cleanupHelpers(docker, log);
  if (removed)
    results.push({
      service: "loge",
      step: "cleanup",
      status: "ok", // like the probe volumes below: not a change a final test should fail on
      detail: `removed ${removed} leftover helper container${removed === 1 ? "" : "s"}`,
    });
  const probes = await cleanupProbes(docker, log);
  if (probes)
    results.push({
      service: "loge",
      step: "cleanup",
      status: "ok", // housekeeping, not a change to the stack: a final test that cleans up still passes
      detail: `removed ${probes} leftover NAS probe volume${probes === 1 ? "" : "s"}`,
    });
  const storage = await prepareStorage(ctx);
  results.push(storage);
  // Without its storage no service is useful (and a NAS volume must never be created empty), so stop here.
  if (storage.status !== "failed")
    try {
      ctx.lockCheck?.();
      // The user's own containers first: found, reached and their keys read before anything is created next to them.
      let adoptedOk: Endpoint["service"][] = [];
      if (Object.keys(config.adopt ?? {}).length) {
        await docker.ensureNetwork(NETWORK, { "loge.managed": "true" });
        inContainer = await attachSelf(ctx);
        // Loge's own container of a service that is adopted now answers to the same name on the loge network: it stops
        // before the user's one is asked for its key (reconcile would stop it a moment later; its data is kept)
        for (const c of await docker.listContainers("loge.managed=true")) {
          const svc = c.Labels["loge.service"];
          if (!svc || !isAdopted(config, svc) || c.State !== "running") continue;
          await docker.stop(c.Id);
          results.push({ service: svc, step: "container", status: "done", detail: "stopped (you adopted your own)" });
        }
        const res = await resolveAdopted(ctx, inContainer);
        for (const e of res.endpoints) {
          adopted.set(e.service, e);
          ids.set(e.service, e.container);
        }
        results.push(...res.results);
        adoptedOk = res.endpoints.map((e) => e.service);
      }
      ctx.lockCheck?.();
      const rec = await reconcile(ctx, wanted, (svc, id) => preseed(ctx, svc, id), opts.beforeImageChange);
      for (const [k, v] of rec.ids) ids.set(k, v);
      results.push(...rec.results);
      results.push(...(await reopenStorage(ctx, rec.ids)));
      inContainer = await attachSelf(ctx);

      ctx.lockCheck?.();
      log("waiting for services");
      opts.progress?.({ stage: "health" });
      const health = await waitHealthy(ctx, wanted, ids);
      results.push(...health);
      // adopted ones answered with their key just now; a short wait covers one that is still starting after a recreate
      const adoptedAnswers = async (id: Endpoint["service"]): Promise<StepResult> => {
        const url = ctx.url(id) + adoptedHealth(id);
        try {
          await until(`${id} health`, async () => (await http(url, { timeoutMs: 5000 })).status < 400, 30_000);
          return { service: id, step: "health", status: "ok" };
        } catch (e) {
          return { service: id, step: "health", status: "failed", detail: (e as Error).message };
        }
      };
      const adoptedHealthResults = await Promise.all(adoptedOk.map(adoptedAnswers));
      results.push(...adoptedHealthResults);

      if (!skipWire) {
        const healthy = new Set(
          [...health, ...adoptedHealthResults].filter((h) => h.status === "ok").map((h) => h.service),
        );
        const present = new Set([...wanted.map((s) => s.id), ...adoptedOk]);
        // from here on: a service can answer once and then crash
        const watch = watchContainers(docker);
        await Promise.all([...healthy].filter((id) => !adopted.has(id as Endpoint["service"])).map(watch));
        ctx.broken = async (id) => (adopted.has(id) ? undefined : (await watch(id)).why);
        const look = async (id: string): Promise<StepResult> => {
          const own = adoptedOk.find((a) => a === id);
          if (own) return adoptedAnswers(own);
          const [row] = await waitHealthy(
            ctx,
            wanted.filter((s) => s.id === id),
            ids,
            LOOK_AGAIN_MS,
            undefined,
            undefined,
            watch,
          );
          return row ?? { service: id, step: "health", status: "ok" }; // an optional one is not waited for
        };
        opts.progress?.({ stage: "setup" });
        results.push(...(await wire(ctx, present, healthy, look)));
      }
      if (config.plugins.includes("player") && config.access.discovery && !noImage)
        results.push(await discoveryResult(ctx));
      // last: the wiring published the name in the tailnet, and the search at home knows this host's addresses
      if (!skipWire && health.some((h) => h.service === "player" && h.status === "ok"))
        results.push(await addressesResult(ctx));
    } catch (e) {
      // another process took the lock over (this one looked stale): stop before the two change the same containers
      if (!(e instanceof LockLostError)) throw e;
      log(e.message);
      results.push(...e.done, { service: "loge", step: "lock", status: "failed", detail: e.message });
    }
  results = oneCause(results);
  const failed = results.filter((r) => r.status === "failed").length;
  // An install from 0.2.1 or older: once every step has passed, each service has its new login and the old password's
  // copy can go. With a failed step it stays, so the next run can still get in where it has to.
  if (!skipWire && !failed && storage.status !== "failed" && secrets.legacyPassword() !== undefined) {
    const did = finishServicePassword(dataDir, store);
    if (did)
      results.push({
        service: "loge",
        step: "login for apps",
        status: "done",
        detail: `the services have their own login now (${config.admin.user}, password shown in the panel under Services); your Loge password is unchanged and no longer saved in plain text: ${did}`,
      });
  }
  log(`login for apps: ${config.admin.user} / password in ${join(store.secretsDir, SERVICE_PASSWORD)}`);
  return {
    results,
    failed,
    changed: results.filter((r) => r.status === "done").length,
    seconds: (Date.now() - t0) / 1000,
  };
}
