// The start page's suggestions: the rows, a catalogue title's way to Jellyfin, and the posters, which come from TMDB
// through this server, so the browser talks to nobody else.
import { Hono } from "hono";
import { has, jellyfinFail } from "../as-user.ts";
import { fail, UpstreamError, upstreamFail, upstreamFetch } from "../http.ts";
import { IMAGE_FILE, IMAGE_SIZES } from "../seerr.ts";
import type { AppEnv, Services } from "../services.ts";
import { SuggestionEngine } from "../suggestions.ts";
import { sendImage } from "./image.ts";
import { ITEM_ID } from "./media.ts";

export function suggestionRoutes(s: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const engine = new SuggestionEngine(s);

  routes.get("/", async (c) => {
    try {
      return c.json(await engine.for(c));
    } catch (err) {
      return jellyfinFail(s, c, err, "suggestions");
    }
  });

  routes.get("/similar/:id", async (c) => {
    const id = c.req.param("id").toLowerCase();
    if (!ITEM_ID.test(id)) return fail(c, "not-found");
    try {
      return c.json(await engine.similar(c, id));
    } catch (err) {
      return jellyfinFail(s, c, err, "similar");
    }
  });

  routes.get("/open/:kind/:tmdb", async (c) => {
    const kind = c.req.param("kind") === "film" ? "Movie" : c.req.param("kind") === "series" ? "Series" : null;
    const tmdb = Number(c.req.param("tmdb"));
    if (!kind || !Number.isInteger(tmdb) || tmdb <= 0 || tmdb > 1e9) return fail(c, "not-found");
    if (!has(c, kind === "Movie" ? "films" : "series")) return fail(c, "not-found");
    try {
      const id = await engine.open(c, kind, tmdb);
      return id ? c.json({ id }) : fail(c, "not-found");
    } catch (err) {
      return jellyfinFail(s, c, err, "open");
    }
  });

  routes.get("/image/:size/:file", async (c) => {
    const { size, file } = c.req.param();
    if (!IMAGE_SIZES.has(size) || !IMAGE_FILE.test(file)) return fail(c, "not-found");
    try {
      const res = await upstreamFetch(s.fetch, "tmdb", `https://image.tmdb.org/t/p/${size}/${file}`, {
        timeoutMs: 10_000,
        signal: c.req.raw.signal,
      });
      return await sendImage(c, res);
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      return upstreamFail(c, err);
    }
  });

  return routes;
}
