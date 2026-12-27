import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { rateLimiter } from "hono-rate-limiter";
import { z } from "zod";
import { adoptedHealth, endpoints } from "../adopt.ts";
import { BackupError, exportBundle } from "../backup.ts";
import { versions } from "../catalog.ts";
import type { Config } from "../config.ts";
import { Secrets } from "../ctx.ts";
import { type Diagnosis, diagnose } from "../doctor.ts";
import { fronted, opens } from "../front.ts";
import { leftOut } from "../front-door.ts";
import { type JobState, jobStates, nextRun, runJob } from "../jobs.ts";
import { LockedError } from "../lock.ts";
import type { NativeService } from "../native.ts";
import { ownImageName } from "../own-image.ts";
import { activePlugins, jobs, links, pluginHosts, services } from "../plugins/index.ts";
import { tailnetUrls } from "../plugins/tailnet.ts";
import type { Job, Link } from "../plugins/types.ts";
import { quickHealth } from "../probe.ts";
import { logCleaner } from "../scrub.ts";
import * as ts from "../tailscale.ts";
import {
  checking,
  checkReleases,
  history,
  lastCheck,
  readPlan,
  rollbackTarget,
  self,
  startSwap,
  swapping,
} from "../update.ts";
import { type Env, type Routes, v } from "./routes.ts";

export function operationRoutes({
  desired,
  need,
  store,
  runner,
  docker,
  dataDir,
  ctxFor,
  notLocked,
  requireUser,
  auth,
  clientIp,
  native,
}: Routes) {
  const managed = async (id: string) => {
    if (!/^[a-z0-9-]+$/.test(id)) throw new HTTPException(400, { message: "bad service id" });
    const ct = (await docker.listContainers("loge.managed=true")).find((x) => x.Labels["loge.service"] === id);
    if (!ct) throw new HTTPException(404, { message: `${id} is not a Loge container` });
    return ct;
  };

  const cleanLog = logCleaner(dataDir);

  // One diagnosis at a time: a second tab or a quick second click gets the answer of the one already going.
  let diagnosing: Promise<Diagnosis> | undefined;

  // the panel password asked again before a backup: as many tries as the sign-in allows
  const passwordLimit = rateLimiter<Env>({
    windowMs: 5 * 60_000,
    limit: 10,
    standardHeaders: "draft-7",
    keyGenerator: (c) => clientIp(c),
    message: { error: "too many attempts, wait 5 minutes" },
  });

  const nativeId = (id: string) => {
    if (!native?.list().some((s) => s.id === id)) throw new HTTPException(404, { message: `no service ${id}` });
    return id;
  };
  /** A process of Loge Desktop in the shape of the containers' rows. */
  const desktopRow = async (s: NativeService) => ({
    id: s.id,
    plugin: s.plugin,
    wanted: true,
    state: s.state as string,
    status: s.status,
    image: `${s.id}:${s.version}`,
    port: s.port,
    portTaken: false,
    healthy: s.state === "running" ? await quickHealth(`http://127.0.0.1:${s.port}${s.health}`) : null,
    link: (s.id === "player" ? null : (links(need()).find((l) => l.service === s.id) ?? null)) as Link | null,
    tailnet: null as string | null,
    // signs the browser in on the way (src/desktop/open.ts); to the player leads "Watch" in the top bar
    open: s.id === "jellyfin" ? "/api/open/jellyfin" : null,
    adopted: false,
  });

  return (
    new Hono<Env>()
      // ---------------------------------------------------------------- plugin jobs
      .get("/jobs", requireUser, (c) => {
        const cfg = desired.current();
        const last = jobStates(store);
        // the jobs that run with this configuration (`jobs`): the same list "Run now" and the schedule use
        const next = (j: Job) => {
          const t = last[j.id] ? nextRun(j, last[j.id] as JobState) : Number.NaN;
          return Number.isNaN(t) ? null : new Date(t).toISOString();
        };
        const runs = new Set(cfg ? jobs(cfg).map((j) => j.id) : []);
        return c.json(
          (cfg ? activePlugins(cfg) : []).flatMap((p) =>
            (typeof p.jobs === "function" ? p.jobs(cfg as Config) : Array.isArray(p.jobs) ? p.jobs : [])
              .filter((j) => runs.has(j.id))
              .map((j) => ({
                id: j.id,
                title: j.title,
                plugin: p.id,
                everyMinutes: j.everyMinutes,
                last: last[j.id] ?? null,
                next: next(j),
              })),
          ),
        );
      })
      .post("/jobs/:id/run", requireUser, async (c) => {
        const cfg = need();
        if (runner.running) throw new HTTPException(409, { message: "a run is in progress; try again afterwards" });
        if (swapping()) throw new HTTPException(409, { message: "an update is in progress" });
        const j = jobs(cfg).find((x) => x.id === c.req.param("id"));
        if (!j) throw new HTTPException(404, { message: "no such job" });
        const r = await runJob(dataDir, store, j, () => {}, native && ((_dir, conf, log) => native.ctx(conf, log)));
        diagnosing = undefined; // a diagnosis that started before this job is not an answer to "did it help?"
        return c.json(r);
      })

      // ---------------------------------------------------------------- doctor
      // `loge doctor` for the signed-in admin: it only reads (no run lock, nothing written, nothing started). The fixes
      // it suggests are the panel's own actions, which the page offers and runs only once the person picks one.
      .get("/doctor", requireUser, async (c) => {
        diagnosing ??= diagnose(dataDir, { docker }).finally(() => {
          diagnosing = undefined;
        });
        // the answer names folders, containers and the panel's user: no cache keeps it
        return c.json(await diagnosing, 200, { "Cache-Control": "no-store" });
      })

      // ---------------------------------------------------------------- updates
      .get("/update", requireUser, async (c) => {
        const me = await self(docker, dataDir).catch(() => undefined);
        return c.json({
          current: versions.loge,
          image: me?.image ?? null,
          inContainer: !!me,
          compose: me?.compose ?? null,
          check: lastCheck(store) ?? null,
          plan: readPlan(dataDir) ?? null,
          history: history(dataDir),
          rollback: rollbackTarget(dataDir) ?? null,
          running: runner.kind ?? null,
          swapping: swapping(),
          checking: checking(),
        });
      })
      .post("/update/check", requireUser, async (c) => c.json(await checkReleases(docker, dataDir, store)))
      .post("/update/start", requireUser, v("json", z.object({ version: z.string().max(32) })), async (c) => {
        const latest = lastCheck(store)?.latest;
        if (checking()) throw new HTTPException(409, { message: "a release check is running; try again in a moment" });
        if (latest?.version !== c.req.valid("json").version)
          throw new HTTPException(409, { message: "that release is not the newest one found; check again" });
        if (runner.running) throw new HTTPException(409, { message: `a ${runner.kind} run is in progress` });
        notLocked();
        try {
          return c.json(await startSwap(docker, dataDir, "update", latest));
        } catch (e) {
          throw new HTTPException(409, { message: (e as Error).message });
        }
      })
      .post("/update/rollback", requireUser, async (c) => {
        const to = rollbackTarget(dataDir);
        if (!to) throw new HTTPException(409, { message: "there is no update to roll back" });
        if (checking()) throw new HTTPException(409, { message: "a release check is running; try again in a moment" });
        if (runner.running) throw new HTTPException(409, { message: `a ${runner.kind} run is in progress` });
        notLocked();
        try {
          return c.json(await startSwap(docker, dataDir, "rollback", to));
        } catch (e) {
          throw new HTTPException(409, { message: (e as Error).message });
        }
      })

      // ---------------------------------------------------------------- backup
      // `loge export` as a download: built in a temp folder (nothing stays on the host), deleted once read.
      .post(
        "/backup",
        requireUser,
        passwordLimit,
        v("json", z.object({ password: z.string().max(200) })),
        async (c) => {
          if (!(await auth.checkPassword(c.req.raw.headers, c.req.valid("json").password)))
            throw new HTTPException(403, { message: "wrong password" });
          const tmp = mkdtempSync(join(tmpdir(), "loge-backup-"));
          try {
            let r: ReturnType<typeof exportBundle>;
            try {
              r = exportBundle(dataDir, tmp);
            } catch (e) {
              if (e instanceof LockedError || e instanceof BackupError)
                throw new HTTPException(409, { message: e.message });
              throw e;
            }
            return c.body(readFileSync(r.path), 200, {
              "Content-Type": "application/gzip",
              "Content-Disposition": `attachment; filename="${basename(r.path)}"`,
              "Cache-Control": "no-store",
              // what the file does not hold (see Exported), for the panel to show: URI-encoded JSON
              "X-Loge-Backup-Notes": encodeURIComponent(JSON.stringify({ outside: r.outside, skipped: r.skipped })),
            });
          } finally {
            rmSync(tmp, { recursive: true, force: true });
          }
        },
      )

      // ---------------------------------------------------------------- services
      .get("/services", requireUser, async (c) => {
        const cfg = desired.current();
        if (native) return c.json(await Promise.all(native.list().map(desktopRow)));
        const running = await docker.listContainers("loge.managed=true");
        const wanted = cfg ? services(cfg, new Secrets(store, cfg)) : [];
        const open = cfg ? links(cfg) : [];
        const tailnet = cfg ? tailnetUrls(cfg, pluginHosts(cfg), store.get<ts.Owned>(ts.OWNED_KEY)) : {};
        const ctx = cfg ? await ctxFor(cfg) : undefined;
        const notOpen = new Set(leftOut(store));
        const ids = [...new Set([...wanted.map((w) => w.id), ...running.map((x) => x.Labels["loge.service"] ?? "")])];
        const list = await Promise.all(
          ids.filter(Boolean).map(async (id) => {
            const w = wanted.find((x) => x.id === id);
            const ct = running.find((x) => x.Labels["loge.service"] === id);
            const image = ct?.Image ?? w?.spec.image ?? "";
            const port = w?.hostPort ?? w?.lanPort ?? null;
            // Caddy runs without this service's port: whatever answers there is not the service
            const portTaken = port !== null && notOpen.has(port);
            const healthy =
              ct?.State === "running" && w?.health && ctx ? await quickHealth(ctx.url(id) + w.health) : null;
            return {
              id,
              plugin: ct?.Labels["loge.plugin"] ?? w?.plugin ?? "",
              wanted: !!w,
              state: ct?.State ?? "missing",
              status: ct?.Status ?? "",
              image: ownImageName(image) ?? image,
              port,
              portTaken,
              healthy,
              link: portTaken ? null : (open.find((l) => l.service === id) ?? null),
              /** https://<tailnet name>[:port] when Tailscale publishes it */
              tailnet: tailnet[id] ?? null,
              // behind Loge's Caddy: the panel signs the user in on the way (src/panel/sso.ts)
              // the player signs the admin in by a hand-off, in every access mode (docs/player.md D4)
              open: portTaken
                ? null
                : id === "player" && w
                  ? "/api/open/player"
                  : w?.lanPort && cfg && opens(id) && fronted(cfg)
                    ? `/api/open/${id}`
                    : null,
            };
          }),
        );
        // the user's own containers Loge adopted: shown, never restarted from here
        const everything = Object.keys(cfg?.adopt ?? {}).length ? await docker.listContainers() : [];
        const adopted = await Promise.all(
          Object.entries(cfg?.adopt ?? {}).map(async ([id, a]) => {
            const e = endpoints(store)[id as keyof Config["adopt"]];
            const ct = everything.find((x) => x.Names.includes(`/${a?.container}`));
            const l = open.find((x) => x.service === id);
            const healthy =
              ct?.State === "running" && e && ctx ? await quickHealth(ctx.url(id) + adoptedHealth(e.service)) : null;
            return {
              id,
              plugin: "adopted",
              wanted: true,
              state: ct?.State ?? "missing",
              status: `${a?.container}${ct?.Status ? `, ${ct.Status}` : ""}`,
              image: ct?.Image ?? "",
              // where it is published on the LAN itself; Loge's Caddy is not in front of it
              port: e?.lanPort ?? null,
              healthy,
              link: l ? { ...l, path: `${e?.urlBase ?? ""}${l.path ?? ""}` || undefined, hint: undefined } : null,
              tailnet: null,
              open: null,
              portTaken: false,
              adopted: true,
            };
          }),
        );
        return c.json([...list.map((x) => ({ ...x, adopted: false })), ...adopted]);
      })
      .get(
        "/services/:id/logs",
        requireUser,
        v("query", z.object({ tail: z.coerce.number().int().min(10).max(5000).default(300) })),
        async (c) => {
          const { tail } = c.req.valid("query");
          const id = c.req.param("id");
          // a few lines more than asked for: a secret that is wrapped at the first line shown is still recognised
          const more = tail + 50;
          const text = native ? native.logs(nativeId(id), more) : await docker.logs((await managed(id)).Id, more, true);
          const logs = cleanLog(text).trimEnd().split("\n").slice(-tail).join("\n");
          return c.json({ logs }, 200, { "Cache-Control": "no-store" });
        },
      )
      .post("/services/:id/restart", requireUser, async (c) => {
        // Not while something else changes the services: an update's backup copies a stopped service's volumes, which a
        // restart would start writing to; an Apply or a job would meet a service that is gone for a moment.
        if (runner.running) throw new HTTPException(409, { message: `a ${runner.kind} run is in progress` });
        if (swapping()) throw new HTTPException(409, { message: "an update is in progress" });
        notLocked();
        if (native) {
          await native.restart(nativeId(c.req.param("id")));
          return c.json({ ok: true });
        }
        const ct = await managed(c.req.param("id"));
        await docker.restart(ct.Id);
        diagnosing = undefined; // the next diagnosis sees the restarted container
        return c.json({ ok: true });
      })
  );
}
