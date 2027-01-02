// The Loge player's server (docs/player.md §0.3): a slim media API over Jellyfin (and Seerr for requests), the `/jf/`
// pass-through for media, and the SPA, on a public listener; settings and hand-offs from the controller on an
// internal one. It never imports Docker, the engine or the panel, so the desktop runs the same process without them.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { AppDevices } from "./app-devices.ts";
import { Catalogue } from "./catalogue.ts";
import { ClipsToForget } from "./clips.ts";
import { lookAgain, versionNow } from "./download-look.ts";
import { Downloads } from "./downloads.ts";
import { GoneAccounts } from "./gone-accounts.ts";
import { HandoffStore } from "./handoff.ts";
import { WatchHistory } from "./history.ts";
import { ownNetworks } from "./household.ts";
import { fail } from "./http.ts";
import { ItemAccess } from "./item-access.ts";
import { JellyfinClient } from "./jellyfin.ts";
import { LastPlayed } from "./last-played.ts";
import { createLogger } from "./log.ts";
import { type Cidr, defaultResolve, type Resolve, TrustedProxies } from "./net.ts";
import { Openers } from "./openers.ts";
import { Playing } from "./playing.ts";
import { LoginLimiter, WindowLimiter } from "./ratelimit.ts";
import { authRoutes, profileRoutes } from "./routes/auth.ts";
import { downloadRoutes, downloadTickets } from "./routes/downloads.ts";
import { historyRoutes } from "./routes/history.ts";
import { internalApp } from "./routes/internal.ts";
import { mediaRoutes } from "./routes/media.ts";
import { addressesRoute, clientLogRoutes, configRoute, healthRoutes, speedRoute } from "./routes/misc.ts";
import { passthrough } from "./routes/passthrough.ts";
import { peopleRoutes } from "./routes/people.ts";
import { requestRoutes } from "./routes/requests.ts";
import { searchRoutes } from "./routes/search.ts";
import { suggestionRoutes } from "./routes/suggestions.ts";
import { Runs } from "./runs.ts";
import { SearchHistoryStore } from "./search-history.ts";
import { csrf, hostGuard, netMiddleware, requireSession, requireSettings, securityHeaders } from "./security.ts";
import { SeerrClient } from "./seerr.ts";
import type { AppEnv, Services } from "./services.ts";
import { cookieTag, type SessionSealers, sessionSealers, TokenChecker } from "./session.ts";
import { SettingsStore } from "./settings.ts";
import { staticSite } from "./static.ts";
import { SuggestionEngine } from "./suggestions.ts";
import { Tickets } from "./tickets.ts";

export interface PlayerOptions {
  dataDir: string;
  /** where films to take along are kept (default: `downloads` in `dataDir`), and what is free there */
  downloadsDir?: string;
  freeBytes?: () => Promise<number>;
  /** how long to wait for Jellyfin to forget a clip (tests) */
  clipPatienceMs?: number;
  /** the controller's secret for the internal listener */
  token: string;
  /** the built SPA; default `player/dist` next to this source tree */
  dist?: string;
  /** Loge Desktop: the panel's address for the pages, and the only `Host` values to answer for */
  desktop?: { panel: string; hosts: string[] };
  fetch?: typeof fetch;
  now?: () => number;
  resolve?: (host: string) => Promise<string[]>;
  /** the networks this process is in (default: from the system) */
  ownNetworks?: () => Cidr[];
  /** where log lines go (default stdout); the settings' secrets are redacted either way */
  logSink?: (line: string) => void;
  /** wait after a wrong password (default 1 s); tests pass 0 */
  failureDelayMs?: number;
  /** how long a film may give no sign of life before the request for it ends (default 30 s) */
  mediaPatienceMs?: number;
}

export interface Player {
  app: Hono<AppEnv>;
  internal: Hono;
  settings: SettingsStore;
  services: Services;
}

/**
 * The built SPA, `player/dist` next to this source tree, as a file path. `URL.pathname` would give `/C:/…` on Windows
 * (and keep `%20`), which no file API opens.
 */
export function distDir(base: string = import.meta.url, windows?: boolean): string {
  return fileURLToPath(new URL("../../player/dist/", base), windows === undefined ? {} : { windows });
}

export const DEFAULT_DIST = distDir();
export const MIN_TOKEN_LENGTH = 32;

const API_PREFIX = "/api";
/**
 * The `/api` paths that work signed out: the shell's config, health, sign-in and the hand-off, an app's question who is
 * there, and browser reports (the sign-in page can fail too). Exact paths, so nothing below them is public by accident.
 */
export const PUBLIC_API: ReadonlySet<string> = new Set([
  "/config",
  "/health",
  "/health/live",
  "/auth/login",
  "/auth/handoff",
  "/auth/proof",
  "/profiles",
  "/client-log",
]);

export function createPlayer(opts: PlayerOptions): Player {
  const now = opts.now ?? Date.now;
  const doFetch = opts.fetch ?? fetch;
  const settings = new SettingsStore(opts.dataDir);
  const logger = createLogger({
    secrets: () => {
      const s = settings.current();
      return [opts.token, ...(s ? [s.session.secret, s.seerr?.apiKey ?? "", s.catalog ?? ""] : [])];
    },
    ...(opts.logSink ? { sink: opts.logSink } : {}),
  });

  const loaded = settings.load();
  if (!loaded.ok && loaded.reason !== "missing") logger.warn("settings.ignored", { reason: loaded.reason });

  const jellyfin = new JellyfinClient({
    url: () => settings.current()?.jellyfin.url ?? null,
    release: () => settings.current()?.release ?? "0",
    fetch: doFetch,
  });

  // Derived from the settings, and rebuilt when they change.
  let sealer: { secret: string; sealer: SessionSealers } | null = null;
  let seerr: { key: string; client: SeerrClient } | null = null;
  const proxies = new TrustedProxies((opts.resolve as Resolve | undefined) ?? defaultResolve, now);
  const apply = () => {
    const s = settings.current();
    proxies.set(s?.trustedProxies ?? []);
  };
  apply();
  settings.onChange(apply);

  const seerrClient = () => {
    const conf = settings.current()?.seerr;
    if (!conf) return null;
    const key = `${conf.url}\n${conf.apiKey}`;
    if (seerr?.key !== key) seerr = { key, client: new SeerrClient({ ...conf, fetch: doFetch }) };
    return seerr.client;
  };

  const playing = new Playing(now);
  const services: Services = {
    playing,
    clips: new ClipsToForget(now, opts.clipPatienceMs),
    downloads: new Downloads({
      dir: opts.downloadsDir ?? join(opts.dataDir, "downloads"),
      now,
      jellyfin,
      playing,
      logger,
      maxBytes: () => settings.current()?.downloads.maxBytes ?? 0,
      secret: () => settings.current()?.session.secret ?? null,
      look: (session, e) => lookAgain(services, session, e),
      find: (session, ip, e) => versionNow(services, { session, ip }, e),
      ...(opts.freeBytes ? { free: opts.freeBytes } : {}),
    }),
    apps: new AppDevices({
      dataDir: opts.dataDir,
      now,
      secret: () => settings.current()?.session.secret ?? null,
      logger,
      gone: (id) => services.downloads.signedOut(id),
    }),
    tickets: new Tickets(now),
    ...(opts.desktop ? { hosts: opts.desktop.hosts, cookieTag: cookieTag(opts.token) } : {}),
    settings,
    logger,
    now,
    fetch: doFetch,
    jellyfin,
    seerr: seerrClient,
    catalogue: new Catalogue({
      dataDir: opts.dataDir,
      settings: () => settings.current(),
      seerr: seerrClient,
      fetch: doFetch,
      now,
      logger,
    }),
    openers: new Openers(),
    runs: new Runs(),
    lastPlayed: new LastPlayed(opts.dataDir, now, (detail) => logger.warn("lastplayed.unsaved", { detail })),
    history: new WatchHistory(opts.dataDir, now, (detail) => logger.warn("history.unsaved", { detail })),
    searches: new SearchHistoryStore(opts.dataDir, now, (detail) => logger.warn("searches.unsaved", { detail })),
    goneAccounts: new GoneAccounts(() => [
      services.history,
      services.lastPlayed,
      services.searches,
      services.apps,
      services.downloads,
    ]),
    sealer: () => {
      const secret = settings.current()?.session.secret;
      if (!secret) return null;
      if (sealer?.secret !== secret) sealer = { secret, sealer: sessionSealers(secret) };
      return sealer.sealer;
    },
    proxies,
    ownNetworks: opts.ownNetworks ?? ownNetworks,
    token: opts.token,
    tokens: new TokenChecker(jellyfin, logger),
    visitors: { seen: false, hidden: false },
    access: new ItemAccess(jellyfin, now),
    logins: new LoginLimiter({ now }),
    clientLog: new WindowLimiter({ now }),
    handoffLimit: new WindowLimiter({ now }),
    proofLimit: new WindowLimiter({ now }),
    handoffs: new HandoffStore(now, (h) => {
      // Best effort: the code was never swapped, so nobody uses this Quick Connect session.
      jellyfin.logout({ token: h.token, device: "Loge", deviceId: h.deviceId }).then(
        (status) => logger.info("handoff.dropped", { upstream: "jellyfin", upstreamStatus: status }),
        () => logger.warn("handoff.dropped", { upstream: "jellyfin", reason: "unreachable" }),
      );
    }),
    failureDelayMs: opts.failureDelayMs ?? 1_000,
    mediaPatienceMs: opts.mediaPatienceMs ?? 30_000,
  };

  services.catalogue.warm();
  settings.onChange(() => services.catalogue.warm());

  const session = requireSession(services);
  const settingsNeeded = requireSettings(services);
  const engine = new SuggestionEngine(services);

  const api = new Hono<AppEnv>();
  api.use("*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => fail(c, "payload-too-large") }));
  api.use("*", csrf());
  api.get("/config", configRoute(services));
  api.route("/health", healthRoutes(services));
  // Everything below needs settings; the routes that work signed out come first.
  api.use("*", settingsNeeded);
  // Deny by default: a route added later needs a session unless it is named here.
  api.use("*", (c, next) => (PUBLIC_API.has(c.req.path.slice(API_PREFIX.length)) ? next() : session(c, next)));
  api.route("/client-log", clientLogRoutes(services));
  api.route("/auth", authRoutes(services));
  api.route("/profiles", profileRoutes(services));
  api.get("/speed", speedRoute());
  api.route("/", downloadRoutes(services));
  api.get("/addresses", addressesRoute());
  api.route("/", mediaRoutes(services));
  api.route("/history", historyRoutes(services));
  api.route("/search", searchRoutes(services, engine));
  api.route("/suggestions", suggestionRoutes(services, engine));
  api.route("/people", peopleRoutes(services, engine));
  api.route("/requests", requestRoutes(services));
  api.notFound((c) => fail(c, "not-found"));

  const app = new Hono<AppEnv>();
  app.use("*", netMiddleware(services));
  app.use("*", hostGuard(services));
  app.use("*", securityHeaders(services));
  // The internal API is never on the public listener, whatever proxy is in front.
  app.all("/internal", (c) => fail(c, "not-found"));
  app.all("/internal/*", (c) => fail(c, "not-found"));
  app.route("/api", api);
  app.all("/jf", (c) => fail(c, "not-found"));
  app.route("/jf/t", downloadTickets(services));
  app.all("/jf/*", passthrough(services));
  app.use("*", staticSite(opts.dist ?? DEFAULT_DIST, opts.desktop?.panel));
  app.notFound((c) => fail(c, "not-found"));
  const onError = (e: Error, c: Parameters<Parameters<typeof app.onError>[0]>[1]) => {
    logger.error("request.error", { route: c.req.routePath, method: c.req.method, detail: e.message });
    return fail(c, "internal");
  };
  app.onError(onError);
  api.onError(onError);

  return { app, internal: internalApp(services, opts.token), settings, services };
}

/**
 * How long a connection stays open for the next request. Counted from the last byte handed to the system, which on a
 * slow line is still on its way for a while: after Node's 5 s a phone that loads a film in parts found the connection
 * closed. A little longer than Caddy keeps its own to here (2 minutes), so that not both end it at the same moment.
 */
const KEEP_ALIVE_MS = 130_000;

/** Starts both listeners from the environment. Refuses to start without a long enough internal token. */
export async function runPlayer(env: NodeJS.ProcessEnv = process.env): Promise<{ close(): Promise<void> }> {
  const token = env.LOGE_PLAYER_TOKEN ?? "";
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`LOGE_PLAYER_TOKEN must be set to at least ${MIN_TOKEN_LENGTH} characters`);
  }
  const port = Number(env.LOGE_PLAYER_PORT ?? 8090);
  const internalPort = Number(env.LOGE_PLAYER_INTERNAL_PORT ?? 8091);
  const hostname = env.LOGE_PLAYER_HOST || "0.0.0.0";
  const dataDir = env.LOGE_PLAYER_DATA || "/data";
  const dist = env.LOGE_PLAYER_DIST || DEFAULT_DIST;
  for (const [name, p] of [
    ["LOGE_PLAYER_PORT", port],
    ["LOGE_PLAYER_INTERNAL_PORT", internalPort],
  ] as const) {
    if (!Number.isInteger(p) || p < 0 || p > 65535) throw new Error(`${name} is not a port: ${p}`);
  }

  const panel = env.LOGE_PLAYER_PANEL ? new URL(env.LOGE_PLAYER_PANEL).origin : undefined;
  const { app, internal, settings, services } = createPlayer({
    dataDir,
    token,
    dist,
    ...(env.LOGE_PLAYER_DOWNLOADS ? { downloadsDir: env.LOGE_PLAYER_DOWNLOADS } : {}),
    ...(panel ? { desktop: { panel, hosts: [`${hostname}:${port}`] } } : {}),
  });
  const listen = (fetchFn: typeof app.fetch | typeof internal.fetch, p: number) =>
    new Promise<ReturnType<typeof serve>>((resolve, reject) => {
      const server = serve(
        { fetch: fetchFn, port: p, hostname, serverOptions: { keepAliveTimeout: KEEP_ALIVE_MS } },
        () => resolve(server),
      );
      server.once("error", reject);
    });
  const publicServer = await listen(app.fetch, port);
  const internalServer = await listen(internal.fetch, internalPort).catch(async (e) => {
    await new Promise((r) => publicServer.close(r));
    throw e;
  });
  const portOf = (srv: ReturnType<typeof serve>, fallback: number) => {
    const a = srv.address();
    return typeof a === "object" && a ? a.port : fallback;
  };
  services.logger.info("player.start", {
    port: portOf(publicServer, port),
    detail: `internal ${portOf(internalServer, internalPort)} on ${hostname}, ${settings.current() ? "configured" : "waiting for settings"}`,
  });
  return {
    close: async () => {
      await services.downloads.close();
      await Promise.all(
        [publicServer, internalServer].map(
          (srv) =>
            new Promise<void>((r) => {
              srv.close(() => r());
              // Long media streams would keep a graceful close waiting; the process is going away anyway.
              (srv as { closeAllConnections?: () => void }).closeAllConnections?.();
            }),
        ),
      );
    },
  };
}
