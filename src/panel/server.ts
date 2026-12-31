// The panel server: Hono with its stock middleware, better-auth under /api/auth, the API, and the built SPA.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve as nodeServe } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { PANEL_PORT } from "../access.ts";
import { versions } from "../catalog.ts";
import { type Config, loadConfig } from "../config.ts";
import { inUnnamedVolume, unnamedVolumeNote } from "../data-volume.ts";
import { lookAtHost } from "../discovery.ts";
import { Docker } from "../docker.ts";
import { makeCtx, run } from "../engine.ts";
import { noticeNewImage, roomToFollow } from "../external-update.ts";
import { cleanupHelpers } from "../helpers.ts";
import { recordRelease } from "../installed.ts";
import { startJobs } from "../jobs.ts";
import { lockHolder } from "../lock.ts";
import type { NativeHost } from "../native.ts";
import { resolveOwnImage } from "../own-image.ts";
import { keepPortsRetried } from "../port-retry.ts";
import { attachSelf } from "../reconcile.ts";
import { Store } from "../secrets.ts";
import { cleanupProbes } from "../storage.ts";
import { diskOf, keepStreamSpace, StreamSpace } from "../stream-space.ts";
import {
  dropOldBackups,
  finishPlan,
  pendingPlan,
  readPlan,
  recoverSwap,
  startUpdateChecks,
  stepsFailed,
  swapping,
} from "../update.ts";
import { forgetClips } from "../wire/clips.ts";
import { internalUrl, playerBehind, sync } from "../wire/player.ts";
import { buildApi, caddyAddresses, clientIpOf } from "./api.ts";
import { API_TOKEN_HEADER, CLIENT_IP_HEADER, createAuth, type PanelAuth } from "./auth.ts";
import { Desired } from "./desired.ts";
import { watchExposure } from "./exposure.ts";
import { panelPortOf } from "./port.ts";
import { Runner, recoverInterruptedRun, revBeforeReading } from "./runner.ts";
import { buildSso, hostnameOf, type SsoDeps, tailnetOrigins } from "./sso.ts";

/**
 * The better-auth endpoints the panel uses. The list is closed on purpose: better-auth serves more (sign-in by e-mail
 * with its own, weaker rate limit, "is this user name taken", account changes), and none of it is needed here.
 */
const SIGN_IN = "/api/auth/sign-in/username";
const CHANGE_PASSWORD = "/api/auth/change-password";
export const AUTH_PATHS = new Set([SIGN_IN, CHANGE_PASSWORD, "/api/auth/sign-out", "/api/auth/get-session"]);

/** Loge Desktop signs in with the launcher's ticket only; nobody knows its account's password. */
const DESKTOP_AUTH_PATHS = new Set(["/api/auth/sign-out", "/api/auth/get-session"]);

const DIST = fileURLToPath(new URL("../../web/dist/", import.meta.url));

/** In the answer to a new Loge password: whether the player ended the sessions made with the old one. */
export const PLAYER_HEADER = "x-loge-player";

/**
 * The player ends the sessions made with the old Loge password as soon as it hears of the new one. The answer is
 * whether it did, nothing without a player. When it does not, the panel tries again every minute (`keepPlayerTold`).
 */
export async function tellPlayer(
  dataDir: string,
  config: Config | undefined,
  warn: (m: string) => void = console.warn,
): Promise<boolean | undefined> {
  if (!config?.plugins.includes("player")) return undefined;
  try {
    const ctx = await makeCtx(dataDir, config, () => {});
    await sync(ctx, internalUrl(ctx));
    return true;
  } catch (e) {
    warn(`the player did not hear of the new Loge password yet: ${(e as Error).message}`);
    return false;
  }
}

/** Also for a change made by `loge password`, and after a restart. Returns a stop function. */
export function keepPlayerTold(
  dataDir: string,
  store: Store,
  config: () => Config | undefined,
  tell = tellPlayer,
  everyMs = 60_000,
): () => void {
  let running = false;
  const t = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      if (playerBehind(store) && (await tell(dataDir, config(), () => {})))
        console.log("the player heard of the new Loge password: sessions made with the old one are over");
    } catch (e) {
      console.error(`player: ${(e as Error).message}`);
    } finally {
      running = false;
    }
  }, everyMs);
  t.unref();
  return () => clearInterval(t);
}

/** The answer for a connection stays the same as long as it is open. */
const ownConnections = new WeakMap<object, boolean>();
/**
 * Whether a request comes from the user Loge belongs to. Not only for signing in: while Loge is stopped, another user of the
 * computer can listen on its port, and a browser that still has the page open would hand over the session.
 */
function ownConnection(c: Context, desktop: DesktopParts): boolean {
  const socket = (c.env as { incoming?: { socket?: { remotePort?: number } } } | undefined)?.incoming?.socket;
  if (!socket) return desktop.sameUser(0);
  const own = ownConnections.get(socket) ?? desktop.sameUser(socket.remotePort ?? 0);
  ownConnections.set(socket, own);
  return own;
}

/** What Loge Desktop puts in place of Docker, Caddy and the password sign-in (src/desktop/server.ts). */
export interface DesktopParts {
  native: (auth: PanelAuth, store: Store) => NativeHost;
  /** opening Jellyfin signed in (src/desktop/open.ts), instead of the sign-in pages behind Caddy */
  open: (auth: PanelAuth, native: NativeHost, config: () => Config | undefined) => Hono;
  /** the Host headers the panel answers to; a web page that points its own name at this computer gets nothing */
  hosts: string[];
  /** tells this install's cookie from that of another one on the same address */
  id: string;
  /** whether the connection from this port of the computer is the user's own; no other is answered */
  sameUser: (clientPort: number) => boolean;
}

export async function createApp(
  dataDir: string,
  docker = new Docker(),
  { desktop, ...opts }: Partial<SsoDeps> & { desktop?: DesktopParts } = {},
) {
  const store = new Store(dataDir);
  // the player's container runs from Loge's own image: known before the Services page plans it (not awaited; a failed
  // lookup leaves it to the next run, which reports it). Loge Desktop has neither image nor Docker.
  if (!desktop) Promise.all([resolveOwnImage(docker), lookAtHost(docker)]).catch(() => undefined);
  const auth = await createAuth(dataDir, store, desktop && `loge-${desktop.id}`);
  const native = desktop?.native(auth, store);
  const caddy = desktop ? async () => [] : caddyAddresses(docker);
  const clientIp = clientIpOf(caddy);
  const runner = new Runner(store);
  const panelPort = opts.panelPort ?? panelPortOf(docker);
  const api = buildApi({ dataDir, store, docker, auth, clientIp, runner, native, panelPort });
  const desired = new Desired(dataDir, store);
  const config = () => (desired.exists() ? desired.current() : undefined);
  const authPaths = desktop ? DESKTOP_AUTH_PATHS : AUTH_PATHS;
  const sso =
    desktop && native
      ? desktop.open(auth, native, config)
      : buildSso({
          dataDir,
          store,
          auth,
          config,
          fromCaddy: async (c) => {
            let remote = "";
            try {
              remote = (getConnInfo(c).remote.address ?? "").replace(/^::ffff:/, "");
            } catch {}
            return !!remote && (await caddy()).includes(remote);
          },
          ...opts,
          panelPort,
        });

  // The tailnet name Loge publishes on, looked up at most every few seconds (it is asked for on every request).
  let tailnet: { at: number; name?: string } | undefined;
  const tailnetName = () => {
    if (!tailnet || Date.now() - tailnet.at > 5000) {
      const cfg = desired.exists() ? desired.current() : undefined;
      tailnet = { at: Date.now(), name: cfg ? tailnetOrigins(cfg, store).name : undefined };
    }
    return tailnet.name;
  };

  const app = new Hono()
    .use(async (c, next) => {
      if (desktop && !desktop.hosts.includes(c.req.header("host") ?? "")) return c.text("unknown address", 421);
      if (desktop && /^\/(api|\.loge)\//.test(c.req.path) && !ownConnection(c, desktop))
        return c.json({ error: "Loge belongs to another user of this computer" }, 403);
      await next();
    })
    // On the tailnet name only the ports of Tailscale Serve speak HTTPS; the other services answer there on their
    // plain LAN ports. An HSTS rule for that name would make browsers ask those ports for HTTPS, so none is set there
    // (and one set by an older release is taken back). Registered first, so it has the last word on the header.
    .use(async (c, next) => {
      await next();
      const name = tailnetName();
      if (name && hostnameOf(c.req.header("host")) === name) c.header("Strict-Transport-Security", "max-age=0");
    })
    .use(
      secureHeaders({
        contentSecurityPolicy: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", "data:"],
          connectSrc: ["'self'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'self'"],
        },
        referrerPolicy: "no-referrer",
      }),
    )
    // Cross-site writes are refused: the Origin (or Sec-Fetch-Site) must be this panel.
    .use(
      "/api/*",
      csrf({
        origin: (origin, c) => {
          try {
            return new URL(origin).host === c.req.header("host");
          } catch {
            return false;
          }
        },
        secFetchSite: "same-origin",
      }),
    )
    .use("/api/*", bodyLimit({ maxSize: 2 * 1024 * 1024 }))
    .use("/.loge/*", bodyLimit({ maxSize: 16 * 1024 }))
    // better-auth: only what the panel's own pages call. Everything else it would serve is closed: sign-up (the setup
    // step creates the only account), and the e-mail sign-in, which has a weaker limit than the user-name one (#28).
    .all("/api/auth/*", async (c) => {
      if (!authPaths.has(c.req.path)) return Response.json({ error: "no such API" }, { status: 404 });
      // changing the password is the panel's API like any other: the cookie alone is not enough
      if (c.req.path === CHANGE_PASSWORD && !(await auth.apiUser(c.req.raw.headers)))
        return Response.json({ message: "login required" }, { status: 401 });
      const headers = new Headers(c.req.raw.headers);
      headers.set(CLIENT_IP_HEADER, await clientIp(c));
      const res = await auth.handle(new Request(c.req.raw, { headers }));
      let told: boolean | undefined;
      if (c.req.path === CHANGE_PASSWORD && res.ok) {
        auth.passwordChanged();
        told = await tellPlayer(dataDir, config());
      }
      if ((c.req.path !== SIGN_IN && c.req.path !== CHANGE_PASSWORD) || !res.ok) return res;
      // the answer that sets a session (a sign-in; a password change ends the others and starts a new one) also
      // carries its API token (see API_TOKEN_HEADER); the cookie alone opens no API
      const token = await auth.apiTokenFor(c.req.raw.headers, res.headers.getSetCookie());
      if (!token && told === undefined) return res;
      const out = new Response(res.body, res);
      if (token) out.headers.set(API_TOKEN_HEADER, token);
      if (told !== undefined) out.headers.set(PLAYER_HEADER, told ? "signed-out" : "waiting");
      return out;
    })
    // UX4: Caddy's session check, the panel's "Open" links and the sign-in page on Jellyfin's and Seerr's origin
    .route("/", sso)
    .route("/api", api)
    .notFound((c) => {
      if (c.req.path.startsWith("/api/")) return c.json({ error: "no such API" }, 404);
      // SPA: every other path is the app's index.html
      const index = join(DIST, "index.html");
      if (!existsSync(index)) return c.text("UI not built (pnpm build:web)", 503);
      const html = readFileSync(index, "utf8");
      // the pages read the edition from here (web/src/lib/edition.ts)
      return c.html(desktop ? html.replace("<html ", '<html data-edition="desktop" ') : html);
    })
    .onError((e, c) => {
      if (e instanceof HTTPException) return c.json({ error: e.message }, e.status);
      console.error(e);
      return c.json({ error: e.message }, 500);
    });
  // static files of the built UI (hashed names under /assets)
  app.get(
    "/assets/*",
    serveStatic({ root: DIST, onFound: (_p, c) => c.header("Cache-Control", "public, max-age=31536000, immutable") }),
  );
  app.get("/favicon.svg", serveStatic({ root: DIST }));
  // the licences of what is in the built UI (scripts/licences/vite.ts)
  app.get("/licenses.txt", serveStatic({ root: DIST }));
  return { app, auth, runner, store, native };
}

/** What an interrupted run or probe left behind, removed when the panel starts. Errors are logged, never thrown. */
export async function cleanupAtStart(
  docker: Pick<Docker, "listContainers" | "remove" | "listVolumes" | "removeVolume">,
  log: (m: string) => void,
  now = Date.now(),
): Promise<void> {
  // helpers (a stuck port check would hold ports 80/443)
  await cleanupHelpers(docker, log, now);
  // NAS probe volumes (they hold the NAS password in their options)
  await cleanupProbes(docker, log, now);
}

/** Runs the panel. Returns what is left to do before the process ends. */
export async function serve(dataDir: string): Promise<() => Promise<void>> {
  const docker = new Docker();
  await docker.ping();
  await cleanupAtStart(docker, (m) => console.log(m));
  await recoverSwap(docker, dataDir);
  try {
    const store = new Store(dataDir);
    await noticeNewImage(dataDir, store);
    recordRelease(store);
  } catch (e) {
    console.error(`release not recorded: ${(e as Error).message}`);
  }
  // Join the loge network (alias loge-panel): the panel reaches services by name, Caddy reaches the panel.
  await attachSelf({ docker }).catch((e: Error) => console.error(`network: ${e.message}`));
  const { app, auth, runner, store } = await createApp(dataDir, docker);
  if (await inUnnamedVolume(docker, dataDir).catch(() => false)) console.warn(`warning: ${unnamedVolumeNote(dataDir)}`);
  if (recoverInterruptedRun(store)) console.log("panel: the last run was cut off by a restart; it shows as failed");
  const engineBusy = () => runner.running || swapping();
  startJobs(dataDir, store, engineBusy);
  keepPortsRetried({ docker, dataDir, engineBusy });
  startUpdateChecks(docker, dataDir, store);
  const desired = new Desired(dataDir, store);
  const config = () => (desired.exists() ? desired.current() : undefined);
  keepPlayerTold(dataDir, store, config);
  forgetClips(dataDir, store);
  watchExposure(docker, store);
  const space = new StreamSpace(docker, config, () => diskOf(dataDir));
  keepStreamSpace(space);
  void finishUpdate(dataDir, docker, runner).catch((e: Error) => console.error(`update: ${e.message}`));
  nodeServe({ fetch: app.fetch, port: PANEL_PORT, hostname: "0.0.0.0" });
  console.log(`loge ${versions.loge}: panel on port ${PANEL_PORT}`);
  const token = auth.token();
  if (token) {
    const line = "=".repeat(56);
    const which =
      "  Only the last token in this log is valid: until there\n  is an account, every restart of Loge makes a new one.";
    console.log(
      `\n${line}\n  Setup token: ${token}\n  Open http://<this host>:${PANEL_PORT} and enter it.\n${which}\n${line}\n`,
    );
  }
  return () => space.release();
}

const AGAIN_MS = 20_000;

/**
 * After a swap (update or rollback), or a new image from outside the panel: bring the services to this release's versions
 * with one Apply run.
 */
export async function finishUpdate(dataDir: string, docker: Docker, runner: Runner, againMs = AGAIN_MS): Promise<void> {
  const plan = await pendingPlan(docker, dataDir);
  if (!plan) return;
  const path = join(dataDir, "loge.yaml");
  if (!existsSync(path)) return finishPlan(dataDir, plan, "done");
  // a job or `loge apply` that was quicker: the services follow after it, instead of the update ending here. Only then
  // the settings are read: what was saved and applied meanwhile must not be taken back.
  while (runner.running || lockHolder(dataDir)) await new Promise((r) => setTimeout(r, 1000));
  let config: ReturnType<typeof loadConfig>;
  const rev = revBeforeReading(dataDir);
  try {
    config = loadConfig(path);
  } catch (e) {
    return finishPlan(dataDir, plan, "failed", `loge.yaml: ${(e as Error).message}`);
  }
  const follow: Parameters<Runner["start"]>[1] = async (log, _progress, record) => {
    log(`${plan.kind === "update" ? "update" : "rollback"} from Loge ${plan.from} to ${plan.to}: services follow`);
    try {
      if (plan.external) await roomToFollow(docker, dataDir, log);
      const apply = () => run(dataDir, config, log, false, { owner: `panel ${plan.kind}`, record });
      let res = await apply();
      // a service that just got a new image may answer late, or the registry was busy: what is done stays done
      for (let again = 0; res.failed && again < 2; again++) {
        log(`${res.failed} step(s) failed; trying again in ${againMs / 1000} s`);
        await new Promise((r) => setTimeout(r, againMs));
        const next = await apply();
        res = { ...next, changed: res.changed + next.changed };
      }
      const p = readPlan(dataDir) ?? plan;
      p.result = { changed: res.changed, failed: res.failed };
      if (res.failed) finishPlan(dataDir, p, "failed", stepsFailed(p, res.failed));
      else {
        finishPlan(dataDir, p, "done");
        // only now: until the services run, an older copy may be the last good one (somebody set the image back before)
        if (p.external)
          await dropOldBackups(dataDir, p.backup).catch((e: Error) => log(`removing old copies: ${e.message}`));
      }
      return res;
    } catch (e) {
      finishPlan(dataDir, readPlan(dataDir) ?? plan, "failed", (e as Error).message);
      throw e;
    }
  };
  runner.start(plan.kind, follow, rev);
}
