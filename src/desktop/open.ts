// "Open" at Jellyfin in Loge Desktop: the browser gets a Jellyfin session on the way ("Watch" leads to Loge's own player,
// NativeHost.watch). On a server Loge's Caddy puts the
// sign-in page on Jellyfin's address (src/panel/sso.ts); here the page is a file in the bundled web app, and it fetches
// the session from the panel with a one-time code.
import { Hono } from "hono";
import type { Config } from "../config.ts";
import type { NativeHost } from "../native.ts";
import type { PanelAuth } from "../panel/auth.ts";
import { Codes, isDevice, JS_DEVICE, JS_STORE_JELLYFIN, jellyfinSession, userOf } from "../panel/sso.ts";
import { HOST } from "./ports.ts";

/** Below Jellyfin's web folder; scripts/desktop/build.ts puts the two files there. */
export const SIGNIN_PAGE = "loge-signin.html";
const SIGNIN_SCRIPT = "loge-signin.js";
const API = "/.loge/signin";

export const signinFiles: Record<string, string> = {
  [SIGNIN_PAGE]: `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer">
<title>Opening Jellyfin</title><script src="${SIGNIN_SCRIPT}" defer></script></head>
<body style="background:#0a0b0f;color:#e8e9ee;font-family:sans-serif"><p id="msg">Opening Jellyfin…</p></body></html>
`,
  [SIGNIN_SCRIPT]: `(async () => {
  const say = (t) => { document.getElementById("msg").textContent = t; };
  const q = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, "", location.pathname);
  const code = q.get("code"), port = Number(q.get("panel"));
  if (!code || !Number.isInteger(port) || port < 1 || port > 65535) return say("Open Jellyfin from Loge.");
${JS_DEVICE}  let r, j = {};
  try {
    r = await fetch("http://${HOST}:" + port + "${API}", { method: "POST", credentials: "omit", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, deviceId, deviceName }) });
    j = await r.json().catch(() => ({}));
  } catch (e) { return say("Loge cannot be reached: " + e.message); }
  if (!r.ok) return say("Sign-in failed: " + (j.error || r.status));
${JS_STORE_JELLYFIN}})();
`,
};

export function buildOpen(d: {
  auth: PanelAuth;
  native: NativeHost;
  config: () => Config | undefined;
  ports: { panel: number; jellyfin: number };
}) {
  const codes = new Codes();
  const origin = `http://${HOST}:${d.ports.jellyfin}`;
  return new Hono()
    .get("/api/open/:service", async (c) => {
      c.header("Cache-Control", "no-store");
      if (c.req.param("service") !== "jellyfin") return c.text("Loge signs in to Jellyfin only", 404);
      // only by a click in the panel or an address typed here: another site must not start a sign-in by linking to this
      if (["cross-site", "same-site"].includes(c.req.header("sec-fetch-site") ?? "")) return c.redirect("/", 302);
      const user = userOf(await d.auth.session(c.req.raw.headers));
      if (!user) return c.redirect("/login", 302);
      const code = codes.issue(user, "jellyfin", origin);
      return c.redirect(`${origin}/web/${SIGNIN_PAGE}#code=${code}&panel=${d.ports.panel}`, 302);
    })
    .use(API, async (c, next) => {
      c.header("Cache-Control", "no-store");
      // the one page that may ask, and read the answer: Jellyfin's address on this computer
      if (c.req.header("origin") !== origin) return c.json({ error: "cross-site request refused" }, 403);
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
      if (c.req.method === "OPTIONS") {
        c.header("Access-Control-Allow-Methods", "POST");
        c.header("Access-Control-Allow-Headers", "Content-Type");
        return c.body(null, 204);
      }
      await next();
    })
    .post(API, async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as {
        code?: unknown;
        deviceId?: unknown;
        deviceName?: unknown;
      };
      const user = typeof body.code === "string" ? codes.take(body.code, "jellyfin", origin) : undefined;
      if (!user) return c.json({ error: "open Jellyfin from Loge again" }, 401);
      const id = typeof body.deviceId === "string" ? body.deviceId : "";
      const name = typeof body.deviceName === "string" ? body.deviceName : "";
      if (!isDevice(id, name)) return c.json({ error: "bad device" }, 400);
      const cfg = d.config();
      if (!cfg) return c.json({ error: "Loge is not set up yet" }, 409);
      try {
        await d.native.ready("jellyfin");
        const device = { id, name };
        const session = d.native.jellyfinSession
          ? await d.native.jellyfinSession(user, device)
          : await jellyfinSession(await d.native.ctx(cfg, () => {}), user, device);
        return c.json(session);
      } catch (e) {
        console.error(`open jellyfin: ${(e as Error).message}`);
        return c.json({ error: (e as Error).message }, 502);
      }
    });
}
