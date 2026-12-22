// A fake AIOStreams with a TMDB add-on for the suggestions' tests: its manifest, lists and single titles, all invented.
// The harness' clock stands in January 2027.
import { Hono } from "hono";

export const CATALOG_SECRET = "encrypted-password-0000";
export const CATALOG_URL = `http://aiostreams.test/stremio/uuid/${CATALOG_SECRET}/manifest.json`;

interface Meta {
  id: string;
  name: string;
  releaseInfo: string;
  poster: string | null;
  genre: string[];
  imdbRating?: string;
  director?: string[];
  adult?: boolean;
  links?: { name: string; category: string; url?: string }[];
}

export const poster = (n: number) => `poster${String(n).padStart(10, "0")}.jpg`;
export const meta = (n: number, name: string, over: Partial<Meta> = {}): Meta => ({
  id: `tmdb:${n}`,
  name,
  releaseInfo: "2010",
  poster: `https://image.tmdb.org/t/p/w342/${poster(n)}`,
  genre: ["Drama"],
  imdbRating: "7.0",
  ...over,
});

export function fakeCatalogue() {
  const calls: string[] = [];
  const headers: Headers[] = [];
  const state = {
    down: false,
    refuse: false,
    noManifest: false,
    films: Array.from({ length: 12 }, (_, i) => meta(3001 + i, `Popular Film ${i + 1}`)),
    series: Array.from({ length: 6 }, (_, i) =>
      meta(4001 + i, `Popular Series ${i + 1}`, { releaseInfo: "2012-2015" }),
    ),
    genre: Array.from({ length: 8 }, (_, i) => meta(5001 + i, `Drama Film ${i + 1}`)),
    /** found by the search */
    hits: [] as Meta[],
    /** premieres by `tmdb:<id>` */
    released: {} as Record<string, string>,
  };
  const app = new Hono();
  const error = { id: "aiostreamserror.x", name: "[x] AIOStreams - Error", description: "Rate Limit Exceeded" };
  const base = `/stremio/uuid/${CATALOG_SECRET}`;
  app.use("*", async (c, next) => {
    calls.push(decodeURIComponent(new URL(c.req.url).pathname.slice(base.length)));
    headers.push(c.req.raw.headers);
    if (state.down) return c.text("down", 502);
    await next();
  });
  app.get(`${base}/manifest.json`, async (c, next) => (state.noManifest ? c.text("down", 502) : next()));
  app.get(`${base}/manifest.json`, (c) =>
    c.json({
      catalogs: ["movie", "series"].flatMap((type) => [
        { type, id: "x1.tmdb.top", extra: [{ name: "genre", options: ["Drama", "Comedy"] }, { name: "skip" }] },
        { type, id: "x1.tmdb.search", extra: [{ name: "search" }] },
        { type, id: "x1.tmdb.trending", extra: [{ name: "genre", options: ["Day", "Week"] }] },
      ]),
    }),
  );
  app.get(`${base}/catalog/:type/*`, (c) => {
    if (state.refuse) return c.json({ metas: [error] });
    const path = decodeURIComponent(new URL(c.req.url).pathname);
    if (path.includes("/search=")) return c.json({ metas: state.hits });
    if (path.includes("/skip=") || path.includes("&skip=") || path.includes("trending")) return c.json({ metas: [] });
    if (path.includes("genre=")) return c.json({ metas: c.req.param("type") === "movie" ? state.genre : [] });
    return c.json({ metas: c.req.param("type") === "movie" ? state.films : state.series });
  });
  app.get(`${base}/meta/:type/:file`, (c) => {
    if (state.refuse) return c.json({ meta: error });
    const id = decodeURIComponent(c.req.param("file")).replace(/\.json$/, "");
    const m =
      [...state.films, ...state.series, ...state.genre, ...state.hits].find((x) => x.id === id) ?? meta(0, "", { id });
    return c.json({ meta: { ...m, name: m.name || "Looked Up", released: state.released[id] ?? null } });
  });
  return { app, calls, headers, state };
}
