import { zValidator } from "@hono/zod-validator";
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { type Config, configSchema } from "../config.ts";
import type { Docker } from "../docker.ts";
import type { makeCtx } from "../engine.ts";
import type { NativeHost } from "../native.ts";
import type { Store } from "../secrets.ts";
import type { PanelAuth } from "./auth.ts";
import type { Desired } from "./desired.ts";
import type { Runner } from "./runner.ts";

export interface Deps {
  dataDir: string;
  store: Store;
  docker: Docker;
  auth: PanelAuth;
  clientIp: (c: Context) => Promise<string>;
  runner?: Runner;
  /** Loge Desktop: the services are processes, and `docker` is not to be used */
  native?: NativeHost;
  /** how often a silent run log says that it is still there (default 15 s) */
  keepAliveMs?: number;
}

export type Env = { Variables: { user: string } };

export interface Routes extends Deps {
  runner: Runner;
  desired: Desired;
  requireUser: MiddlewareHandler<Env>;
  need: () => Config;
  ctxFor: (config: Config) => ReturnType<typeof makeCtx>;
  notLocked: () => void;
}

/** zod validation that answers 400 with `{error}` (thrown, so the RPC types only carry the success shape). */
export const v = <T extends "json" | "query", S extends z.ZodType>(target: T, schema: S) =>
  zValidator(target, schema, (r) => {
    if (!r.success)
      throw new HTTPException(400, {
        message: r.error.issues.map((i) => `${i.path.join(".") || target}: ${i.message}`).join("; "),
      });
  });

// Request bodies. Sections reuse the loge.yaml schema, so the UI gets the same types the engine validates with.
export const S = configSchema.shape;
export const secretsIn = z
  .object({
    nasPassword: z.string().max(500),
    debridKey: z.string().max(500),
    acmeRoot: z.string().max(20_000),
    jellyfinKey: z.string().max(200),
    vpnLogin: z
      .object({
        user: z.string().max(500),
        password: z.string().max(500),
        file: z.string().max(20_000),
        certificate: z.string().max(20_000),
        key: z.string().max(20_000),
      })
      .partial(),
  })
  .partial()
  .optional();
