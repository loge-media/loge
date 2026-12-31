// The panel's JSON API (Hono). The UI imports `AppType` and calls it through Hono RPC, so both sides share these types.

import { timingSafeEqual } from "node:crypto";
import { getConnInfo } from "@hono/node-server/conninfo";
import { type Context, Hono } from "hono";
import { getSignedCookie, setSignedCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { rateLimiter } from "hono-rate-limiter";
import { z } from "zod";
import { JELLYFIN_KEY_FOR } from "../adopt/report.ts";
import { NETWORK, versions } from "../catalog.ts";
import type { Config } from "../config.ts";
import { SERVICE_PASSWORD, Secrets } from "../ctx.ts";
import { inUnnamedVolume } from "../data-volume.ts";
import { DESKTOP_SECTIONS } from "../desktop/config.ts";
import type { Docker } from "../docker.ts";
import { makeCtx, run } from "../engine.ts";
import { LockedError, lockHolder, lockProblem } from "../lock.ts";
import { streamProbe } from "../probe.ts";
import { logCleaner } from "../scrub.ts";
import { swapping } from "../update.ts";
import { Desired, SECTIONS } from "./desired.ts";
import { desktopRoutes, SERVER_ONLY } from "./desktopRoutes.ts";
import { isPublicIpv4, onPublicAddress } from "./exposure.ts";
import { operationRoutes } from "./operationRoutes.ts";
import { profileRoutes } from "./profileRoutes.ts";
import { type Deps, type Env, S, secretsIn, v } from "./routes.ts";
import { listRunLogs, readRunLog } from "./runLogs.ts";
import { type Check, Runner } from "./runner.ts";
import { setupRoutes } from "./setupRoutes.ts";
import { sourceRoutes } from "./sourceRoutes.ts";
import { hostnameOf } from "./sso.ts";
import { stackHealth } from "./stack.ts";

export type { Deps } from "./routes.ts";

const SETUP_COOKIE = "loge_setup";

/**
 * Client address from the socket and an X-Forwarded-For header. The header counts only when the socket is one of the
 * `trusted` addresses (Loge's Caddy); Caddy replaces untrusted incoming values, so its last entry is the real client.
 */
export function clientAddress(remote: string, forwardedFor: string | undefined, trusted: string[]): string {
  const addr = remote.replace(/^::ffff:/, "");
  if (addr && forwardedFor && trusted.includes(addr)) {
    const fwd = forwardedFor
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .pop();
    if (fwd) return fwd;
  }
  return addr || "unknown";
}

/** Current addresses of the `loge-caddy` container on the loge network (none when Caddy is not running), cached 30 s. */
export function caddyAddresses(docker: Docker, ttlMs = 30_000): () => Promise<string[]> {
  let cached: { at: number; addrs: Promise<string[]> } | undefined;
  return () => {
    if (!cached || Date.now() - cached.at > ttlMs) {
      const addrs = docker
        .inspect("loge-caddy")
        .then((i) => {
          const net = i?.State.Running ? i.NetworkSettings?.Networks?.[NETWORK] : undefined;
          return [net?.IPAddress, net?.GlobalIPv6Address].filter((a): a is string => !!a);
        })
        .catch(() => []);
      cached = { at: Date.now(), addrs };
    }
    return cached.addrs;
  };
}

/** Client address of a request: the socket, or X-Forwarded-For when the request comes from Loge's Caddy container. */
export function clientIpOf(trusted: () => Promise<string[]>): (c: Context) => Promise<string> {
  return async (c) => {
    let remote = "";
    try {
      remote = getConnInfo(c).remote.address ?? "";
    } catch {}
    const fwd = c.req.header("x-forwarded-for");
    return clientAddress(remote, fwd, fwd ? await trusted() : []);
  };
}

const configPatch = z.object({
  storage: S.storage.optional(),
  access: S.access.optional(),
  hardware: S.hardware.optional(),
  mode: S.mode.optional(),
  content: S.content.optional(),
  plugins: S.plugins.optional(),
  presets: S.presets.optional(),
  sources: S.sources.optional(),
  timezone: S.timezone.optional(),
  locale: S.locale.optional(),
  adopt: S.adopt.optional(),
  player: S.player,
  profiles: S.profiles,
  secrets: secretsIn,
  step: z.string().max(40).optional(),
});

export function buildApi(d: Deps) {
  const { store, auth, dataDir, clientIp, native } = d;
  const desired = new Desired(dataDir, store);
  const runner = d.runner ?? new Runner(store);

  // Asked once: the mounts of a container never change. Not awaited, so a slow Docker does not hold up the page.
  let unnamedVolume = false;
  if (!native)
    (d.unnamedVolume ?? (() => inUnnamedVolume(d.docker, dataDir)))().then(
      (v) => {
        unnamedVolume = v;
      },
      () => undefined,
    );

  const need = (): Config => {
    const c = desired.current();
    if (!c) throw new HTTPException(409, { message: "setup is not complete: storage is missing" });
    return c;
  };
  const ctxFor = (c: Config, log: (m: string) => void = () => {}) =>
    native ? native.ctx(c, log) : makeCtx(dataDir, c, log);

  // the session cookie alone is not enough: see API_TOKEN_HEADER in auth.ts
  const requireUser = createMiddleware<Env>(async (c, next) => {
    const user = await auth.apiUser(c.req.raw.headers);
    if (!user) throw new HTTPException(401, { message: auth.hasAdmin() ? "login required" : "setup required" });
    c.set("user", user);
    await next();
  });

  const setupLimit = rateLimiter<Env>({
    windowMs: 5 * 60_000,
    limit: 10,
    standardHeaders: "draft-7",
    keyGenerator: (c) => clientIp(c),
    message: { error: "too many attempts, wait 5 minutes" },
  });

  /** Another process (CLI apply, a job) holds the run lock: refuse instead of starting a run that fails at once. */
  const notLocked = () => {
    const holder = lockHolder(dataDir);
    const message = holder ? new LockedError(holder).message : lockProblem(dataDir);
    if (message) throw new HTTPException(409, { message });
  };

  /** Goes up with every saved change (sections or secrets): what the wizard's Apply has applied, and what not yet. */
  const configRev = () => store.get<number>("panel.rev") ?? 0;
  /**
   * The sections a person saved in the panel. Until a page is saved its values are the schema's defaults, and the wizard
   * may suggest better ones (the GPU it found, the browser's language). A configuration from before this list existed
   * counts as chosen throughout. Loge Desktop writes its own at the first start: nobody has chosen anything in that one.
   */
  const touched = (): string[] =>
    store.get<string[]>("panel.touched") ?? (desired.current() && !native ? [...SECTIONS] : []);

  const startRun = (kind: "apply" | "test") => {
    const c = need();
    if (swapping()) throw new HTTPException(409, { message: "an update is in progress" });
    notLocked();
    try {
      return runner.start(
        kind,
        async (log, progress) => {
          const owner = `panel ${kind}`;
          const res = native ? await native.run(c, log, owner) : await run(dataDir, c, log, false, { owner, progress });
          if (kind !== "test") return res;
          // Final test: this run must have changed nothing, and with streaming a probe title must play.
          const checks: Check[] = [
            {
              name: "services healthy",
              ok: res.results.every((x) => x.step !== "health" || x.status === "ok"),
              detail: `${res.results.filter((x) => x.step === "health").length} services`,
            },
            {
              name: "nothing left to change",
              ok: res.changed === 0 && res.failed === 0,
              detail: `${res.changed} changed, ${res.failed} failed`,
            },
          ];
          // Loge Desktop only streams
          const instead = native ? "" : `, or pick "Download only" on What for`;
          // no source is a choice (Sources, "Continue without a source"): said, not failed, and there is nothing to play yet
          if (c.plugins.includes("streaming") && !c.sources.streamAddons.length) {
            checks.push({
              name: "streaming not tested",
              ok: true,
              detail: "no stream add-on is picked yet; pick one on Sources, then run this test again",
            });
          } else if (c.plugins.includes("streaming")) {
            let probe: { ok: boolean; detail: string; found?: boolean };
            try {
              probe = await streamProbe(await ctxFor(c, log), log);
            } catch (e) {
              probe = { ok: false, detail: (e as Error).message };
            }
            // the free add-ons alone rarely deliver: name the likely reason next to what the probe saw, once it got as far
            // as streams (a title not found at all has its own reason, which the probe names)
            if (!probe.ok && probe.found && !c.sources.debrid)
              probe.detail = `${probe.detail.replace(/\.$/, "")}. Without a debrid account streaming finds next to nothing: add one on Sources${instead}`;
            // a stream depends on services outside this host: setup may be finished without it, once the user says so
            checks.push({ name: "probe title plays", ok: probe.ok, detail: probe.detail, optional: true });
          }
          for (const x of checks) log(`${x.ok ? "ok" : "FAILED"}: ${x.name} (${x.detail})`);
          if (checks.every((x) => x.ok)) store.set("panel.setupDone", true);
          return { ...res, failed: res.failed + checks.filter((x) => !x.ok).length, checks };
        },
        configRev(),
      );
    } catch (e) {
      throw new HTTPException(409, { message: (e as Error).message });
    }
  };

  const pending = () => (runner.lastApply()?.rev ?? configRev()) !== configRev();
  const stack = stackHealth({
    dataDir,
    store,
    docker: d.docker,
    desired,
    busy: () => runner.running || swapping(),
    pending,
  });

  const routes = { ...d, desired, runner, requireUser, need, ctxFor, notLocked, pending };

  return (
    new Hono<Env>()
      .use(async (c, next) => {
        const path = c.req.path.replace(/^\/api/, "");
        if (native && SERVER_ONLY.some((p) => path === p || path.startsWith(`${p}/`)))
          throw new HTTPException(404, { message: "not part of Loge Desktop" });
        await next();
      })
      // ---------------------------------------------------------------- health (the image's HEALTHCHECK)
      // No session, no Docker, no state.json: a slow Docker daemon or a broken file must not make the panel "unhealthy".
      .get("/health", (c) => c.json({ ok: true, version: versions.loge }))
      // for an uptime monitor: is everything Loge runs up? No session, so it says yes or no and nothing else
      .get("/health/stack", async (c) => {
        const ok = await stack();
        c.header("Cache-Control", "no-store");
        return c.json({ ok }, ok ? 200 : 503);
      })
      // ---------------------------------------------------------------- setup + session
      .get("/state", async (c) => {
        const existing = !auth.hasAdmin() && desired.exists() ? desired.current() : undefined;
        // signed in means: this page can use the API (cookie and token), not just that a cookie came along
        const user = (await auth.apiUser(c.req.raw.headers)) ?? null;
        return c.json({
          version: versions.loge,
          admin: auth.hasAdmin(),
          user,
          setupDone: !!store.get("panel.setupDone"),
          // a B0 install (loge.yaml, no panel account yet): the admin step takes over its login
          existingAdmin: existing?.admin.user ?? null,
          running: runner.kind ?? null,
          // this server, or this visitor, is on the internet: the page then says what plain http means there
          internet:
            !native &&
            (onPublicAddress(store) ||
              isPublicIpv4(hostnameOf(c.req.header("host")) ?? "") ||
              isPublicIpv4(await clientIp(c))),
          // the settings are in a volume that a new container would not find (src/data-volume.ts)
          unnamedVolume: !!user && unnamedVolume,
        });
      })
      .post("/setup/token", setupLimit, v("json", z.object({ token: z.string().max(64) })), async (c) => {
        if (auth.hasAdmin()) throw new HTTPException(409, { message: "setup is done; sign in instead" });
        if (!auth.checkToken(c.req.valid("json").token))
          throw new HTTPException(403, {
            message: "wrong setup token: take the last one in the log, since every restart of Loge makes a new one",
          });
        await setSignedCookie(c, SETUP_COOKIE, "ok", auth.secret, {
          httpOnly: true,
          sameSite: "Strict",
          path: "/api/setup",
          maxAge: 1800,
          secure: c.req.header("x-forwarded-proto") === "https",
        });
        return c.json({ ok: true });
      })
      .post(
        "/setup/admin",
        setupLimit,
        v(
          "json",
          z.object({
            user: z.string().regex(/^[a-zA-Z0-9._-]{2,32}$/, "user name: 2–32 letters, digits, . _ -"),
            password: z.string().min(10, "password: at least 10 characters").max(200),
          }),
        ),
        async (c) => {
          if ((await getSignedCookie(c, auth.secret, SETUP_COOKIE)) !== "ok" || !auth.token())
            throw new HTTPException(403, { message: "enter the setup token first" });
          const { user, password } = c.req.valid("json");
          const existing = desired.exists() ? desired.current() : undefined;
          if (existing) {
            // Taking over an install made without the panel (loge.yaml and `loge apply`): whoever knows the services'
            // login may become the panel's admin. That is the password the services have: the old shared one of an
            // install up to 0.2.1 until the next Apply has replaced it, else the generated one.
            const s = new Secrets(store, existing);
            const pw = Buffer.from(s.legacyPassword() ?? s.servicePassword());
            const typed = Buffer.from(password);
            if (user !== existing.admin.user || typed.length !== pw.length || !timingSafeEqual(typed, pw))
              throw new HTTPException(403, {
                message: `use the services' login of this install: user ${existing.admin.user}, password in ${store.secretsDir}/${s.legacyPassword() ? "admin.pass" : SERVICE_PASSWORD}`,
              });
          }
          // the panel's password is kept by better-auth only, as a hash in panel.db: never in a file (#25)
          const headers = await auth.createAdmin(user, password, c.req.raw.headers);
          if (!existing) {
            store.set("panel.draft", {
              ...(store.get<Record<string, unknown>>("panel.draft") ?? {}),
              version: 1,
              admin: { user },
            });
          }
          for (const v of headers.getSetCookie()) c.header("Set-Cookie", v, { append: true });
          c.header("Set-Cookie", `${SETUP_COOKIE}=; Path=/api/setup; Max-Age=0`, { append: true });
          return c.json({
            ok: true,
            apiToken: (await auth.apiTokenFor(c.req.raw.headers, headers.getSetCookie())) ?? null,
          });
        },
      )

      // The login Loge gave the services (Jellyfin's user, the download client, Audiobookshelf): what a TV or phone app
      // asks for. Shown on request to the signed-in admin; it is not the panel's password.
      .get("/apps-login", requireUser, (c) => {
        const cfg = desired.current();
        if (!cfg) return c.json({ user: null, password: null, pending: false });
        const s = new Secrets(store, cfg);
        // an install from 0.2.1 or older before its next Apply: the services still have the old shared password
        const pending = s.legacyPassword() !== undefined;
        return c.json({ user: cfg.admin.user, password: pending ? null : s.servicePassword(), pending });
      })

      // ---------------------------------------------------------------- loge.yaml
      .get("/config", requireUser, (c) => {
        const cfg = desired.current();
        return c.json({
          config: (cfg ?? desired.raw()) as Partial<Config>,
          valid: !!cfg,
          secrets: desired.secretsSet(),
          setupDone: !!store.get("panel.setupDone"),
          step: store.get<string>("panel.step") ?? null,
          touched: touched(),
          rev: configRev(),
        });
      })
      .put("/config", requireUser, v("json", configPatch), async (c) => {
        if (runner.running) throw new HTTPException(409, { message: "a run is in progress" });
        const { secrets, step, ...parsed } = c.req.valid("json");
        // zod fills defaults even into optional sections; only what the request actually names may change.
        const sent = new Set(Object.keys(await c.req.json<Record<string, unknown>>()));
        const sections = Object.fromEntries(Object.entries(parsed).filter(([k]) => sent.has(k)));
        const other = native && Object.keys(sections).find((k) => !(DESKTOP_SECTIONS as readonly string[]).includes(k));
        if (other) throw new HTTPException(400, { message: `${other} cannot be changed in Loge Desktop` });
        let res: { valid: boolean; error?: string };
        const before = touched();
        const was = JSON.stringify([desired.raw(), desired.secretsSet()]);
        try {
          res = desired.save(sections, secrets);
        } catch (e) {
          throw new HTTPException(400, { message: (e as Error).message });
        }
        // the same settings saved again (a second tab, Continue twice) leave nothing new to apply
        const typed = Object.values(secrets ?? {}).some((x) => !!x);
        if (typed || JSON.stringify([desired.raw(), desired.secretsSet()]) !== was)
          store.set("panel.rev", configRev() + 1);
        if (Object.keys(sections).length)
          store.set("panel.touched", [...new Set([...before, ...Object.keys(sections)])]);
        if (step) store.set("panel.step", step);
        // whose key that is: the Existing stack page says "saved" for this container only
        if (secrets?.jellyfinKey?.trim()) store.set(JELLYFIN_KEY_FOR, desired.current()?.adopt?.jellyfin?.container);
        return c.json(res);
      })

      .route("/", setupRoutes(routes))
      // ---------------------------------------------------------------- runs
      .post("/apply", requireUser, (c) => {
        return c.json({ started: true, id: startRun("apply") });
      })
      // The wizard's Apply after Sources: starts only when these settings have not been applied yet. A reload, a second
      // tab or another device finds the run that is going, or the result for these settings, and starts nothing.
      .post("/apply/auto", requireUser, (c) => {
        if (runner.running)
          return c.json({ started: false, running: runner.kind ?? null, id: runner.id ?? null, last: null });
        const done = runner.lastApply();
        if (done && done.rev === configRev())
          return c.json({ started: false, running: null, id: done.id ?? null, last: done });
        return c.json({ started: true, running: "apply", id: startRun("apply"), last: null });
      })
      .post("/test", requireUser, (c) => {
        return c.json({ started: true, id: startRun("test") });
      })
      .get("/run", requireUser, (c) =>
        c.json({
          running: runner.kind ?? null,
          id: runner.id ?? null,
          last: runner.last() ?? null,
          // saved, and not on the server yet; a final test applies the settings as well
          pending: pending() && runner.last()?.rev !== configRev(),
        }),
      )
      // the logs of the last runs, for the page to save as a file
      .get("/run/logs", requireUser, (c) => c.json(listRunLogs(dataDir), 200, { "Cache-Control": "no-store" }))
      .get("/run/logs/:name", requireUser, (c) => {
        const name = c.req.param("name");
        const text = readRunLog(dataDir, name);
        if (text === undefined) throw new HTTPException(404, { message: "this log is not there (any more)" });
        // once more as a whole: a secret may have become known, or been wrapped, since the lines were written
        return c.text(logCleaner(dataDir)(text), 200, {
          "Content-Disposition": `attachment; filename="loge-${name}"`,
          "Cache-Control": "no-store",
        });
      })
      .get("/run/events", requireUser, (c) =>
        streamSSE(c, async (s) => {
          // Writes go out in order; the stream ends only after the last one ("done") is written.
          let chain = Promise.resolve();
          let alive: ReturnType<typeof setInterval> | undefined;
          await new Promise<void>((resolve) => {
            const off = runner.subscribe((e) => {
              const data = typeof e.data === "string" ? e.data : JSON.stringify(e.data);
              chain = chain.then(() => s.writeSSE({ event: e.event, data }));
              if (e.event === "done") void chain.then(resolve);
            });
            s.onAbort(() => {
              off();
              resolve();
            });
            // a long image pull logs nothing for minutes; proxies in front of the panel close a silent connection
            alive = setInterval(() => {
              chain = chain.then(async () => void (await s.write(": keep-alive\n\n")));
            }, d.keepAliveMs ?? 15_000);
          });
          clearInterval(alive);
          await chain;
        }),
      )
      .post("/finish", requireUser, (c) => {
        store.set("panel.setupDone", true);
        return c.json({ ok: true });
      })

      .route("/", sourceRoutes(routes))
      .route("/", operationRoutes(routes))
      .route("/", profileRoutes(routes))
      .route("/", desktopRoutes(routes))
  );
}

export type AppType = ReturnType<typeof buildApi>;
