// The part of the panel's API only Loge Desktop has: signing in with the launcher's ticket, the way to the player, and quitting.
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { type Env, type Routes, v } from "./routes.ts";

/**
 * What needs Docker, a network or a server around it. The desktop edition answers these with 404 before their handlers
 * run (they would ask for a Docker that is not there, and the backup for a password that nobody knows).
 */
export const SERVER_ONLY = [
  "/setup",
  "/browse",
  "/storage",
  "/access",
  "/hardware",
  "/adopt",
  "/update",
  "/backup",
  "/doctor",
  "/profiles",
];

export function desktopRoutes({ native, auth, runner, requireUser }: Routes) {
  const host = () => {
    if (!native) throw new HTTPException(404, { message: "no such API" });
    return native;
  };
  return (
    new Hono<Env>()
      .post("/desktop/session", v("json", z.object({ ticket: z.string().max(64) })), async (c) => {
        const headers = await host().redeem(c.req.valid("json").ticket, c.req.raw.headers);
        if (!headers) throw new HTTPException(403, { message: "This link was used already or is too old." });
        const cookies = headers.getSetCookie();
        for (const k of cookies) c.header("Set-Cookie", k, { append: true });
        return c.json({ apiToken: (await auth.apiTokenFor(c.req.raw.headers, cookies)) ?? null });
      })
      // "Watch": to be asked again while it answers with what it waits for
      .post("/desktop/watch", requireUser, async (c) => {
        const h = host();
        try {
          return c.json(await h.watch(c.get("user"), getCookie(c)));
        } catch (e) {
          console.error(`watch: ${(e as Error).message}`);
          throw new HTTPException(502, { message: (e as Error).message });
        }
      })
      .post("/desktop/quit", requireUser, (c) => {
        const h = host();
        if (runner.running)
          throw new HTTPException(409, { message: "a run is in progress; quit when it has finished" });
        // the answer leaves first
        setTimeout(() => h.quit(), 200);
        return c.json({ ok: true });
      })
  );
}
