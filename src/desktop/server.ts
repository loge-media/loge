// The running Loge Desktop: one background process with the panel, the jobs and the two services as its children.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve as nodeServe } from "@hono/node-server";
import { versions } from "../catalog.ts";
import { loadConfig } from "../config.ts";
import { Secrets } from "../ctx.ts";
import { startJobs } from "../jobs.ts";
import { recoverInterruptedRun, revBeforeReading } from "../panel/runner.ts";
import { createApp } from "../panel/server.ts";
import { Store } from "../secrets.ts";
import { forgetClips } from "../wire/clips.ts";
import { DESKTOP_USER, ensureConfig } from "./config.ts";
import { acquireInstance, type Status, serveControl } from "./control.ts";
import { createHost, dropRunLock, NO_DOCKER, needsWiring, SERVICES } from "./host.ts";
import { buildOpen } from "./open.ts";
import { buildId, bundle, instanceId, noteSocket, openDirs, socketPath } from "./paths.ts";
import { choosePorts, HOST } from "./ports.ts";
import { peerUser } from "./proc.ts";
import { serviceSpecs } from "./services.ts";
import { createSessions } from "./session.ts";
import { Supervisor } from "./supervisor.ts";
import { bundleRoot, source } from "./update/handover.ts";
import { installed } from "./update/program.ts";
import { target } from "./update/release.ts";
import { createUpdater } from "./update/updater.ts";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

/** Runs until it is told to stop; resolves with false at once when another Loge has this data folder. */
export async function runDesktop(): Promise<boolean> {
  const d = openDirs();
  // kept until the process ends
  if (!acquireInstance(d.data)) return false;
  const supervisor = new Supervisor({ logDir: d.logs, pidDir: join(d.data, "run"), log });

  // The launcher can ask and stop from the first moment to the last: a Loge that does not answer would count as none.
  let state: Status["state"] = "starting";
  let quitting: Promise<void> | undefined;
  let closeAll = async () => {};
  let reaping: Promise<unknown> = Promise.resolve();
  let open: (() => string) | undefined;
  let url: string | undefined;
  let player: string | undefined;
  let setupDone: (() => boolean) | undefined;
  const quit = () => {
    quitting ??= (async () => {
      log("stopping");
      state = "stopping";
      await closeAll().catch((e: Error) => log(`stop: ${e.message}`));
      await reaping.catch((e: Error) => log(`stop: ${e.message}`));
      await supervisor.stopAll();
      log("stopped");
      control.close();
      process.exit(0);
    })();
  };
  const socket = socketPath(d.data);
  const key = randomBytes(32).toString("hex");
  const control = await serveControl(
    socket,
    {
      status: () => ({
        version: versions.loge,
        build: buildId(),
        state,
        pid: process.pid,
        ...(url ? { url } : {}),
        ...(player ? { player } : {}),
        services: Object.fromEntries(
          SERVICES.map((id) => [id, supervisor.has(id) ? supervisor.status(id).state : "stopped"]),
        ),
      }),
      open: () => {
        if (state !== "running" || !open) throw new Error(`Loge is ${state}`);
        return open();
      },
      setupDone: () => !!setupDone?.(),
      stop: quit,
    },
    key,
  );
  noteSocket(d.data, socket, key);
  // logging out or shutting down ends the session's processes with one of these
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(s, quit);

  const b = bundle();
  dropRunLock(d.data);
  // before the ports are chosen: a service left behind would look like another program on its port
  reaping = supervisor.reap();
  await reaping;
  const store = new Store(d.data);
  const ports = await choosePorts(store);
  player = `http://${HOST}:${ports.player}`;
  const config = ensureConfig(d.data);
  for (const s of serviceSpecs(b, d, ports, new Secrets(store, config))) supervisor.add(s);

  const from = source();
  const system = target();
  const updates = createUpdater({
    dataDir: d.data,
    version: versions.loge,
    log,
    ...(system ? { install: installed(bundleRoot(), system, d.data) } : {}),
    ...(from ? { source: from } : {}),
  });
  const reopen = (window: boolean) => {
    // its window starts Loge again by itself (`reopen` in WindowStart); without one a launcher does, once this has ended
    if (!window)
      spawn(process.execPath, ["--disable-warning=ExperimentalWarning", MAIN, "restart", "--no-browser"], {
        cwd: d.data,
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      }).unref();
    else quit();
  };
  const panelHost = `${HOST}:${ports.panel}`;
  let sessions: ReturnType<typeof createSessions> | undefined;
  let host: ReturnType<typeof createHost> | undefined;
  const { app, runner, native } = await createApp(d.data, NO_DOCKER, {
    desktop: {
      native: (auth, st) => {
        sessions = createSessions({ auth, store: st, user: DESKTOP_USER });
        host = createHost({ dirs: d, store: st, ports, supervisor, quit, redeem: sessions.redeem, reopen, updates });
        return host;
      },
      open: (auth, native, current) => buildOpen({ auth, native, config: current, ports }),
      hosts: [panelHost],
      id: instanceId(d.data),
      // the ticket is in the browser's command line, which other users of this computer can read
      sameUser: (port) => peerUser(port, ports.panel) === userInfo().uid,
    },
  });
  const tickets = sessions;
  if (!native || !tickets) throw new Error("the panel was built without its desktop parts");
  await tickets.ensureAccount(panelHost);

  if (recoverInterruptedRun(store)) log("the last run was cut off; it shows as failed");
  // told to stop in the meantime: quit() ends the process
  if (quitting) return true;
  open = () => `http://${panelHost}/open#ticket=${tickets.issue()}`;
  setupDone = () => !!store.get("panel.setupDone");
  const server = nodeServe({ fetch: app.fetch, port: ports.panel, hostname: HOST }, () => {
    if (!quitting) state = "running";
    url = `http://${panelHost}`;
    log(`loge ${versions.loge} desktop: panel on http://${panelHost}, data in ${d.data}`);
  });
  server.once("error", (e: Error) => {
    log(`panel: ${e.message}`);
    quit();
  });
  updates.start();
  closeAll = async () => {
    server.close();
    await updates.close();
    // open pages keep their event streams; they must not hold up the end
    if ("closeAllConnections" in server) server.closeAllConnections();
  };

  await Promise.all(SERVICES.map((id) => supervisor.start(id)));
  host?.claim(config).catch((e: Error) => {
    if (!quitting) log(`jellyfin's account: ${e.message}`);
  });
  startJobs(
    d.data,
    store,
    () => runner.running || !!quitting,
    (_dir, c, l) => native.ctx(c, l),
  );
  forgetClips(d.data, store, (_dir, c, l) => native.ctx(c, l));
  // after an update of Loge, or when a port had to change: bring the services' settings in line without being asked
  if (store.get("panel.setupDone") && needsWiring(store, d.data, ports))
    runner.start(
      "apply",
      async (l, _progress, record) => {
        const res = await native.run(loadConfig(join(d.data, "loge.yaml")), l, "start");
        record(res);
        return res;
      },
      revBeforeReading(d.data),
    );
  return true;
}
