// The desktop's counterpart of src/engine.ts: the services run as processes, then the same wiring steps as on a server.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { versions } from "../catalog.ts";
import { type Config, loadConfig } from "../config.ts";
import { type Ctx, Secrets, type StepResult } from "../ctx.ts";
import type { Docker } from "../docker.ts";
import type { RunResult } from "../engine.ts";
import { http, sleep } from "../http.ts";
import { acquireRunLock, LockLostError } from "../lock.ts";
import type { NativeHost, NativeService } from "../native.ts";
import { playerCode } from "../panel/sso.ts";
import { cookieName, cookieTag } from "../player/session.ts";
import type { PluginId } from "../plugins/meta.ts";
import type { Store } from "../secrets.ts";
import { oneCause, wire } from "../wire/index.ts";
import { wizard } from "../wire/jellyfin.ts";
import { connect, TOKEN as PLAYER_TOKEN } from "../wire/player.ts";
import { buildId, type Dirs, serviceDir } from "./paths.ts";
import { HOST, type Ports } from "./ports.ts";
import type { Supervisor } from "./supervisor.ts";

export const SERVICES = ["jellyfin", "aiostreams", "player"] as const;
type ServiceId = (typeof SERVICES)[number];
const isService = (id: string): id is ServiceId => (SERVICES as readonly string[]).includes(id);

/** Shared code that still asks for Docker is a mistake in the desktop edition; say so instead of failing obscurely. */
export const NO_DOCKER = new Proxy({} as Docker, {
  get(_t, key) {
    if (typeof key === "symbol" || key === "then") return undefined;
    throw new Error(`Loge Desktop has no Docker (asked for ${key})`);
  },
});

/** For which build, data folder and ports the services were last wired without a failure. */
const WIRED_KEY = "desktop.wired";
const wiredMark = (dataDir: string, ports: Ports) =>
  `${versions.loge} ${buildId()} ${dataDir} ${JSON.stringify(ports)}`;
export const needsWiring = (store: Store, dataDir: string, ports: Ports) =>
  store.get<string>(WIRED_KEY) !== wiredMark(dataDir, ports);

const HEALTH: Record<ServiceId, string> = {
  jellyfin: "/health",
  aiostreams: "/api/v1/status",
  player: "/api/health/live",
};
/** How long a service gets to answer again after a step that needs it has failed. */
const LOOK_AGAIN_MS = 60_000;

/** For a service that is slow but gets on: AIOStreams' data sets, a Jellyfin that says it is still starting. */
const PATIENT_MS = 10 * 60_000;
const PLUGIN: Record<ServiceId, PluginId> = { jellyfin: "core", aiostreams: "streaming", player: "player" };

export function createHost(o: {
  dirs: Dirs;
  store: Store;
  ports: Ports;
  supervisor: Supervisor;
  quit: () => void;
  redeem: NativeHost["redeem"];
  reopen: NativeHost["reopen"];
  updates: NativeHost["updates"];
}): NativeHost & { claim(config: Config): Promise<void> } {
  const { dirs, store, ports, supervisor } = o;
  const known = (id: string): ServiceId => {
    if (!isService(id)) throw new Error(`${id} is not a service of Loge Desktop`);
    return id;
  };
  const restart = async (id: string) => {
    await supervisor.restart(known(id));
    await supervisor.ready(id);
  };

  const ctxFor = (config: Config, log: (m: string) => void, lockCheck?: () => void): Ctx => ({
    config,
    docker: NO_DOCKER,
    native: {
      restart,
      dataDir: (id) => serviceDir(dirs, known(id)),
      playerInternal: `http://${HOST}:${ports.playerInternal}`,
    },
    store,
    secrets: new Secrets(store, config),
    url: (id) => {
      // Between the end of a service and its next start another program could take the port, and would be sent passwords:
      // "running" means that it was this service's own process that answered.
      const { state } = supervisor.status(known(id));
      if (state !== "running") throw new Error(`${id} is ${state === "starting" ? "just starting" : "not running"}`);
      return `http://${HOST}:${ports[known(id)]}`;
    },
    container: (id) => (isService(id) ? supervisor.pid(id)?.toString() : undefined),
    log,
    broken: async (id) => {
      const { state, note } = supervisor.status(known(id));
      return state === "failed" ? `is not running${note ? ` (${note})` : ""}` : undefined;
    },
    lockCheck,
  });

  let claiming: Promise<void> | undefined;
  /**
   * Create Jellyfin's account as soon as it is up, not only at the first Apply: until then its own setup is open to every
   * program and web page on this computer.
   */
  const claim = (config: Config) => {
    claiming ??= (async () => {
      for (let tries = 1; ; tries++)
        try {
          await supervisor.ready("jellyfin");
          await wizard(ctxFor(config, () => {}));
          return;
        } catch (e) {
          if (tries === 5) throw e;
          await sleep(tries * 1000);
        }
    })();
    return claiming;
  };

  const run = async (config: Config, log: (m: string) => void, owner: string): Promise<RunResult> => {
    const t0 = Date.now();
    const lock = acquireRunLock(dirs.data, owner, log);
    try {
      log(`loge ${versions.loge} desktop: plugins ${config.plugins.join(", ")}`);
      let results: StepResult[] = [];
      try {
        for (const id of SERVICES) {
          lock.check();
          const outdated = supervisor.outdated(id);
          // its process is there, but its start failed: only a new one can come up
          const stuck = !!supervisor.pid(id) && supervisor.status(id).state === "failed";
          if (supervisor.pid(id) && !outdated && !stuck) continue;
          await (outdated || stuck ? supervisor.restart(id) : supervisor.start(id));
          results.push({
            service: id,
            step: "process",
            status: "done",
            detail: outdated
              ? "restarted with the new settings"
              : stuck
                ? "restarted, its start had failed"
                : "started",
          });
        }
        lock.check();
        // name what it waits for: one service that hangs is otherwise only "waiting" until it gives up
        const waiting = new Set<string>(SERVICES);
        log(`waiting for ${[...waiting].join(", ")}`);
        const left = (id: string, how: string) => {
          waiting.delete(id);
          if (waiting.size) log(`${id} ${how}; waiting for ${[...waiting].join(", ")}`);
        };
        const health = await Promise.all(
          SERVICES.map(async (id): Promise<StepResult> => {
            try {
              // its data sets are 100 MB, and its own downloads give up after a while
              const slow = id === "aiostreams" && config.content.includes("anime");
              if (slow) log("aiostreams loads its anime data at the first start; that can take some minutes");
              await supervisor.ready(id, slow ? PATIENT_MS : undefined, {
                patientMs: PATIENT_MS,
                busy: () => log(`${id} says it is still starting; waiting for it up to ${PATIENT_MS / 60_000} minutes`),
              });
              // Two at once would get in each other's way; if it failed, the wizard step says why. Only once Jellyfin
              // answers: the account's attempts wait for it up to five times, which made a stuck Jellyfin cost 12 minutes.
              // They end late, too, when its API does not follow; then the next Apply waits for them again.
              if (id === "jellyfin" && claiming) {
                const settled = claiming.then(
                  () => true,
                  () => true,
                );
                if (!(await Promise.race([settled, sleep(Math.max(0, t0 + PATIENT_MS - Date.now()))])))
                  throw new Error(
                    `jellyfin answers, but its account is still not created; the next Apply goes on from there. Its log: ${join(dirs.logs, "jellyfin.log")}`,
                  );
              }
              left(id, "answers");
              return { service: id, step: "health", status: "ok" };
            } catch (e) {
              left(id, "did not come up");
              return { service: id, step: "health", status: "failed", detail: (e as Error).message };
            }
          }),
        );
        results.push(...health);
        const healthy = new Set(health.filter((h) => h.status === "ok").map((h) => h.service));
        const look = (id: string) =>
          supervisor.ready(known(id), LOOK_AGAIN_MS).then(
            (): StepResult => ({ service: id, step: "health", status: "ok" }),
            (e: Error): StepResult => ({ service: id, step: "health", status: "failed", detail: e.message }),
          );
        results.push(...(await wire(ctxFor(config, log, lock.check), new Set(SERVICES), healthy, look)));
      } catch (e) {
        // the computer slept for longer than the lock lasts, and a job or a second window took it over (src/engine.ts)
        if (!(e instanceof LockLostError)) throw e;
        log(e.message);
        results.push(...e.done, { service: "loge", step: "lock", status: "failed", detail: e.message });
      }
      results = oneCause(results);
      const failed = results.filter((r) => r.status === "failed").length;
      if (!failed) store.set(WIRED_KEY, wiredMark(dirs.data, ports));
      return {
        results,
        failed,
        changed: results.filter((r) => r.status === "done").length,
        seconds: (Date.now() - t0) / 1000,
      };
    } finally {
      lock.release();
    }
  };

  return {
    claim,
    run,
    ctx: async (config, log) => ctxFor(config, log),
    ready: (id) => supervisor.ready(known(id), 60_000),
    list: () =>
      SERVICES.map((id): NativeService => {
        const s = supervisor.status(id);
        const since = new Date(s.since).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
        return {
          id,
          plugin: PLUGIN[id],
          state: s.state,
          status: s.note ?? (s.state === "running" ? `since ${since}` : ""),
          // the player is Loge itself
          version: id === "player" ? versions.loge : ((versions.images[id] ?? "").split(":").pop() ?? ""),
          port: ports[id],
          health: HEALTH[id],
        };
      }),
    watch: async (user, cookies) => {
      for (const [id, title] of [
        ["jellyfin", "Jellyfin"],
        ["player", "The player"],
      ] as const) {
        const { state, note } = supervisor.status(id);
        if (state === "starting") return { waits: `${title} is starting` };
        if (state !== "running") throw new Error(`${title} is not running${note ? `: ${note}` : ""}`);
      }
      const player = `http://${HOST}:${ports.player}`;
      const c = ctxFor(loadConfig(join(dirs.data, "loge.yaml")), () => {});
      // Not only with a run: after an update or a moved port it would still have Jellyfin's old address, and the run that
      // is under way may wait minutes for AIOStreams first. Changes nothing when it has them.
      await connect(c);
      // a new session every time would leave Jellyfin with a long list of devices
      const name = cookieName(false, cookieTag(c.secrets.get(PLAYER_TOKEN)));
      if (cookies[name]) {
        const headers = { Cookie: `${name}=${cookies[name]}` };
        if ((await http(`${player}/api/auth/me`, { headers, timeoutMs: 10_000 })).status === 200)
          return { url: `${player}/` };
      }
      // the window is signed in without a password, so there is none to change
      const { code } = await playerCode(c, user, null);
      // in the fragment: it stays out of logs and the Referer
      return { url: `${player}/auth/handoff#code=${encodeURIComponent(code)}` };
    },
    logs: (id, tail) => supervisor.logs(known(id), tail),
    restart,
    redeem: o.redeem,
    quit: o.quit,
    reopen: o.reopen,
    updates: o.updates,
  };
}

/** A run lock left in the data folder belongs to a Loge that is gone: only one desktop runs per data folder. */
export const dropRunLock = (dataDir: string) => rmSync(join(dataDir, "run.lock"), { force: true });
