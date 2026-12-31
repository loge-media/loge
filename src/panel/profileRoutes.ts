// The household's profiles: what became of them, their passwords and signing a TV in. Who they are is configuration
// (`profiles` in loge.yaml) and goes the way of every section: PUT /api/config, then Apply.
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { isAdopted } from "../config.ts";
import type { StepResult } from "../ctx.ts";
import { acquireRunLock, LockedError } from "../lock.ts";
import {
  connectTv,
  homeHolds,
  PASSWORD_MIN,
  PIN_MIN,
  passwordProblem,
  setPassword,
  status,
} from "../wire/household.ts";
import { addressesHidden, internalUrl, sync } from "../wire/player.ts";
import { type Env, type Routes, v } from "./routes.ts";
import type { RunSummary } from "./runner.ts";

/** Whether the run the services follow got the profiles and the player's rules in place; another step may have failed. */
function reached(last: RunSummary | undefined): boolean {
  if (!last?.failed) return true;
  const failed = (r: StepResult) => r.status === "failed" || r.status === "skipped";
  const people = last.results.filter((r) => r.service === "jellyfin" && r.step === "household profiles");
  return people.length > 0 && !people.some(failed) && !last.results.some((r) => r.service === "player" && failed(r));
}

export function profileRoutes({ dataDir, desired, need, store, runner, ctxFor, requireUser, pending }: Routes) {
  const refuse = (e: unknown): never => {
    throw new HTTPException(409, { message: (e as Error).message });
  };
  const known = (id: string) => {
    const cfg = need();
    const p = cfg.profiles?.find((x) => x.id === id);
    if (!p) throw new HTTPException(404, { message: "no such profile" });
    return { cfg, p };
  };
  return new Hono<Env>()
    .get("/profiles", requireUser, async (c) => {
      const cfg = desired.current();
      const ctx = cfg && (await ctxFor(cfg));
      const [list, hidden] = ctx
        ? await Promise.all([status(ctx), ctx.config.plugins.includes("player") && addressesHidden(ctx)])
        : [[], false];
      return c.json({
        list,
        /** "at home only" works: profiles may go without a password or have a short PIN */
        home: cfg ? homeHolds({ config: cfg, store }) : true,
        pinMin: PIN_MIN,
        passwordMin: PASSWORD_MIN,
        /** titles can be added at all: what someone may add matters for requests and for favourites */
        newTitles: !!cfg && cfg.mode !== "streaming",
        ownSeerr: !!cfg && isAdopted(cfg, "seerr"),
        player: !!cfg?.plugins.includes("player"),
        /** Docker hides who is asking, so the player opens nothing without a real password (src/player/household.ts) */
        hidden,
        /** the configuration was saved since the last Apply: names and rules here may not be the ones in use */
        pending: pending() || !reached(runner.followed()),
      });
    })
    .post("/profiles/:id/password", requireUser, v("json", z.object({ password: z.string().max(200) })), async (c) => {
      const { cfg, p } = known(c.req.param("id"));
      const { password } = c.req.valid("json");
      const problem = passwordProblem({ config: cfg, store }, password);
      if (problem) throw new HTTPException(400, { message: problem });
      if (runner.running) throw new HTTPException(409, { message: `a ${runner.kind} run is in progress` });
      // a run writes the same accounts: none may start in between, from the panel or the command line
      let lock: ReturnType<typeof acquireRunLock>;
      try {
        lock = acquireRunLock(dataDir, "panel profile password");
      } catch (e) {
        if (e instanceof LockedError) throw new HTTPException(409, { message: e.message });
        throw e;
      }
      try {
        const ctx = await ctxFor(cfg);
        const a = await setPassword(ctx, p.id, password).catch(refuse);
        // The tiles say who needs a PIN. When the player does not answer, the next Apply tells it.
        const told = cfg.plugins.includes("player")
          ? await sync(ctx, internalUrl(ctx)).then(
              () => true,
              () => false,
            )
          : true;
        return c.json({ lock: a.lock, told });
      } finally {
        lock.release();
      }
    })
    .post(
      "/profiles/:id/tv",
      requireUser,
      v("json", z.object({ code: z.string().regex(/^\d{6}$/, "the code has 6 digits") })),
      async (c) => {
        const { cfg, p } = known(c.req.param("id"));
        await connectTv(await ctxFor(cfg), p.id, c.req.valid("json").code).catch(refuse);
        return c.json({ ok: true });
      },
    );
}
