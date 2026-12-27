// The internal listener (docs/player.md §0.3 D3): only the controller (or the desktop) talks to it, on a port that is
// never published and that Caddy never routes. Every path needs `Authorization: Bearer <LOGE_PLAYER_TOKEN>`.
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ClipAnswerSchema, HandoffRequestSchema, HistoryPushSchema, PlayerSettingsSchema } from "../contracts.ts";
import { fail, readJson } from "../http.ts";
import type { Services } from "../services.ts";

/**
 * Constant-time comparison of the presented token with ours. Both sides are hashed first, so the buffers have equal
 * length whatever was sent and the comparison time says nothing about the length either.
 */
export function tokenMatches(presented: string | undefined, token: string): boolean {
  if (!presented) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

export function internalApp(s: Services, token: string): Hono {
  const app = new Hono();

  // room for a part of the history with the longest names
  app.use("/internal/*", bodyLimit({ maxSize: 1024 * 1024, onError: (c) => fail(c, "payload-too-large") }));
  app.use("/internal/*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
    if (!tokenMatches(presented, token)) return fail(c, "unauthorized");
    await next();
  });

  app.put("/internal/config", async (c) => {
    const body = await readJson(c, PlayerSettingsSchema);
    if (!body.ok) return body.res;
    const { hash, changed } = s.settings.save(body.data);
    s.logger.info("settings.saved", { detail: changed ? "changed" : "unchanged" });
    return c.json({ hash });
  });

  app.get("/internal/config", (c) => c.json({ hash: s.settings.hash() }));

  app.post("/internal/handoff", async (c) => {
    if (!s.settings.current()) return fail(c, "unavailable", { detail: "not-configured" });
    const body = await readJson(c, HandoffRequestSchema);
    if (!body.ok) return body.res;
    // The panel changed its password and could not say so: a sign-in with the new one says it, too.
    const { settings } = s;
    const now = settings.current();
    if (now?.loge && body.data.loge !== null && body.data.loge > now.loge.epoch)
      settings.save({ ...now, loge: { ...now.loge, epoch: body.data.loge } });
    return c.json({ code: s.handoffs.issue(body.data) });
  });

  app.get("/internal/clips", async (c) => {
    const seconds = Math.min(50, Math.max(0, Number(c.req.query("wait")) || 0));
    return c.json({ clips: await s.clips.next(seconds * 1000, c.req.raw.signal) });
  });

  app.post("/internal/clips", async (c) => {
    const body = await readJson(c, ClipAnswerSchema);
    if (!body.ok) return body.res;
    s.clips.answer(body.data.rowId, body.data.ok);
    return c.json({ ok: true });
  });

  app.get("/internal/history", (c) => c.json({ until: s.history.until }));

  app.post("/internal/history", async (c) => {
    const body = await readJson(c, HistoryPushSchema);
    if (!body.ok) return body.res;
    s.history.take(body.data);
    // A long history comes in parts, all with the same list of accounts; only the last one has `until`.
    if (body.data.until !== null) s.goneAccounts.listed(body.data.users.map((u) => u.id));
    return c.json({ until: s.history.until });
  });

  app.get("/internal/health", (c) =>
    c.json({ ok: true, configured: s.settings.current() !== null, hidden: s.visitors.hidden && !s.visitors.seen }),
  );

  app.notFound((c) => fail(c, "not-found"));
  app.onError((e, c) => {
    s.logger.error("internal.error", { detail: e.message });
    return fail(c, "internal");
  });
  return app;
}
