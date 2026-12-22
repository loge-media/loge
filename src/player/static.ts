// The built SPA (`player/dist`): hashed files under /assets are cached for a year, index.html never, and any other
// path without a file extension is the app's own route and gets index.html. Without a build there is a short page
// that says so, so a container started from a broken image explains itself.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./services.ts";

const NOT_BUILT = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Loge player</title></head>
<body><h1>Loge player</h1><p>The player app was not built (pnpm build:player).</p></body></html>
`;

const REVALIDATE = /^\/(sw\.js|registerSW\.js|manifest\.webmanifest)$/;

/** What the pages read before the first request (src/desktop/page.ts): the edition, and where its settings are. */
const asDesktop = (html: string, panel: string) =>
  html.replace("<html ", `<html data-edition="desktop" data-panel="${panel}" `);

export function staticSite(dist: string, panel?: string): MiddlewareHandler<AppEnv> {
  // Without a build there is nothing to serve (and serveStatic would complain about the missing folder).
  const files = existsSync(dist) ? serveStatic<AppEnv>({ root: dist }) : null;
  const index = join(dist, "index.html");

  return async (c, next) => {
    const path = c.req.path;
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    // The API, the media prefix and the internal paths answer for themselves, also with a 404.
    if (/^\/(api|jf|internal)(\/|$)/i.test(path)) return next();
    if (path !== "/index.html" && /\.[A-Za-z0-9]+$/.test(path)) {
      let found = false;
      if (files) {
        const res = await files(c, async () => {});
        found = res instanceof Response || c.finalized;
        if (res instanceof Response) c.res = res;
      }
      if (!found) return c.json({ error: "not-found" }, 404);
      if (c.res.ok && !c.res.headers.has("Cache-Control")) {
        c.res.headers.set(
          "Cache-Control",
          path.startsWith("/assets/")
            ? "public, max-age=31536000, immutable"
            : REVALIDATE.test(path)
              ? "no-cache"
              : "public, max-age=3600",
        );
      }
      return c.res;
    }
    c.header("Cache-Control", "no-store");
    if (!existsSync(index) || !statSync(index).isFile()) return c.html(NOT_BUILT, 503);
    const html = readFileSync(index, "utf8");
    return c.html(panel ? asDesktop(html, panel) : html);
  };
}
