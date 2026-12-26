// A fake Seerr for the player's request tests: users linked to Jellyfin ids, search, titles, requests and the image
// proxy, with invented titles. It checks the API key and records which user every call acted as (`X-API-User`).
import { Hono } from "hono";

export const SEERR_KEY = "seerr-api-key-0000";
const ADA = "a".repeat(32);
const BEN = "b".repeat(32);

export interface SeerrCall {
  method: string;
  path: string;
  query: URLSearchParams;
  apiUser: string | null;
  body: string;
}

interface Req {
  id: number;
  status: number;
  createdAt: string;
  type: string;
  media: {
    tmdbId: number;
    mediaType: string;
    status: number;
    jellyfinMediaId?: string | null;
    /** what Radarr or Sonarr is downloading for it right now */
    downloadStatus?: unknown[];
  };
  seasons: { seasonNumber: number }[];
  requestedBy: { id: number };
}

export function fakeSeerr() {
  const calls: SeerrCall[] = [];
  // Ben (an admin) is linked; Ada is not until she is imported.
  const users: { id: number; jellyfinUserId: string | null; permissions: number; displayName: string }[] = [
    { id: 1, jellyfinUserId: BEN, permissions: 2, displayName: "ben" },
    { id: 7, jellyfinUserId: null, permissions: 32, displayName: "local-only" },
  ];
  const requests: Req[] = [
    {
      id: 50,
      status: 1,
      createdAt: "2026-12-01T10:00:00.000Z",
      type: "movie",
      media: { tmdbId: 1001, mediaType: "movie", status: 2 },
      seasons: [],
      requestedBy: { id: 1 },
    },
  ];
  const permissionsSet: { id: number; permissions: number }[] = [];
  let nextUser = 10;
  let nextRequest = 100;
  let proxyWorks = true;
  /** what people did, by their TMDB id */
  const credits: Record<string, { cast: Record<string, unknown>[]; crew: Record<string, unknown>[] }> = {};
  /** title lookups in flight now, and the most at once */
  const titleCalls = { now: 0, max: 0 };

  const app = new Hono();
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    const body = c.req.method === "GET" ? "" : await c.req.raw.clone().text();
    calls.push({
      method: c.req.method,
      path: url.pathname,
      query: url.searchParams,
      apiUser: c.req.header("x-api-user") ?? null,
      body,
    });
    if (url.pathname === "/api/v1/status") return c.json({ version: "3.5.0" });
    if (c.req.header("x-api-key") !== SEERR_KEY) return c.json({ message: "no" }, 403);
    await next();
  });

  const actor = (c: { req: { header: (n: string) => string | undefined } }) => {
    const h = c.req.header("x-api-user");
    // Seerr acts as the owner for an empty header; the player must never rely on that.
    return h === undefined || h === "" ? 1 : Number(h);
  };

  app.get("/api/v1/user", (c) => {
    const take = Number(c.req.query("take") ?? 10);
    const skip = Number(c.req.query("skip") ?? 0);
    return c.json({
      pageInfo: { pages: Math.ceil(users.length / take), pageSize: take, results: users.length, page: 1 },
      results: users.slice(skip, skip + take),
    });
  });
  app.get("/api/v1/user/:id", (c) => {
    const u = users.find((x) => x.id === Number(c.req.param("id")));
    return u ? c.json(u) : c.json({ message: "not found" }, 404);
  });
  // Like Seerr: a Jellyfin user who already has a Seerr user is skipped, so the answer can be empty.
  app.post("/api/v1/user/import-from-jellyfin", async (c) => {
    const b = (await c.req.json()) as { jellyfinUserIds: string[] };
    await new Promise((r) => setTimeout(r, 5));
    const fresh = b.jellyfinUserIds.filter((id) => !users.some((u) => u.jellyfinUserId === id));
    const made = fresh.map((id) => {
      const u = { id: nextUser++, jellyfinUserId: id, permissions: 32, displayName: id.slice(0, 4) };
      users.push(u);
      return u;
    });
    return c.json(made, 201);
  });
  app.post("/api/v1/user/:id/settings/permissions", async (c) => {
    const b = (await c.req.json()) as { permissions: number };
    const id = Number(c.req.param("id"));
    permissionsSet.push({ id, permissions: b.permissions });
    const u = users.find((x) => x.id === id);
    if (u) u.permissions = b.permissions;
    return c.json({ permissions: b.permissions });
  });

  const titles: Record<string, Record<string, unknown>> = {
    "movie:1001": { id: 1001, title: "Invented Request", releaseDate: "2020-05-01", posterPath: "/abcdefghij1.jpg" },
    "movie:1002": {
      id: 1002,
      title: "Invented Owned",
      releaseDate: "2019-01-01",
      posterPath: "/abcdefghij2.jpg",
      mediaInfo: { status: 5, jellyfinMediaId: "1".repeat(32) },
    },
    "tv:2001": {
      id: 2001,
      name: "Invented Show",
      firstAirDate: "2018-03-03",
      posterPath: "/abcdefghij3.png",
      seasons: [
        { seasonNumber: 0, episodeCount: 2 },
        { seasonNumber: 1, episodeCount: 8 },
        { seasonNumber: 2, episodeCount: 8 },
      ],
      mediaInfo: { status: 4, seasons: [{ seasonNumber: 1, status: 5 }] },
    },
  };

  app.get("/api/v1/search", (c) => {
    // Seerr 3.5 (its OpenAPI validator) refuses reserved characters in the query as sent, `+` for a space among them
    if (/[:/?#[\]@!$&'()*+,;=]/.test(/[?&]query=([^&]*)/.exec(c.req.url)?.[1] ?? ""))
      return c.json({ message: "Parameter 'query' must be url encoded." }, 400);
    return c.json({
      page: 1,
      totalPages: 1,
      totalResults: 4,
      results: [
        { ...titles["movie:1001"], mediaType: "movie" },
        { ...titles["movie:1002"], mediaType: "movie" },
        { ...titles["tv:2001"], mediaType: "tv" },
        { id: 3, mediaType: "person", name: "Invented Person" },
      ],
    });
  });
  /** What is popular: one title nobody has, one the library has, one for adults, one without a poster. */
  const lists = (kind: "movie" | "tv", from: number) => {
    const name = kind === "movie" ? "title" : "name";
    const date = kind === "movie" ? "releaseDate" : "firstAirDate";
    const entry = (n: number, over: Record<string, unknown> = {}) => ({
      id: from + n,
      [name]: `Wanted ${kind} ${n}`,
      [date]: "2015-01-01",
      posterPath: `/wanted${from + n}00000.jpg`,
      ...over,
    });
    return {
      results: [
        ...[1, 2, 3, 4, 5, 6].map((n) => entry(n)),
        entry(7, { mediaInfo: { status: 5 } }),
        entry(8, { adult: true }),
        entry(9, { posterPath: null }),
        entry(10, { [date]: "2099-01-01" }),
      ],
    };
  };
  app.get("/api/v1/discover/trending", (c) => {
    if (c.req.query("page") !== "1") return c.json({ results: [] });
    return c.json(c.req.query("mediaType") === "tv" ? lists("tv", 7000) : lists("movie", 6000));
  });
  app.get("/api/v1/movie/:id/recommendations", (c) => c.json(lists("movie", 8000)));
  app.get("/api/v1/tv/:id/recommendations", (c) => c.json(lists("tv", 9000)));

  app.get("/api/v1/person/:id/combined_credits", (c) => {
    const found = credits[c.req.param("id")];
    return found ? c.json(found) : c.json({ message: "Unable to retrieve combined credits." }, 500);
  });

  app.get("/api/v1/movie/:id", async (c) => {
    titleCalls.now++;
    titleCalls.max = Math.max(titleCalls.max, titleCalls.now);
    await new Promise((r) => setTimeout(r, 5));
    titleCalls.now--;
    const t = titles[`movie:${c.req.param("id")}`];
    return t ? c.json(t) : c.json({ message: "not found" }, 404);
  });
  app.get("/api/v1/tv/:id", (c) => {
    const t = titles[`tv:${c.req.param("id")}`];
    return t ? c.json(t) : c.json({ message: "not found" }, 404);
  });

  app.post("/api/v1/request", async (c) => {
    const b = (await c.req.json()) as { mediaType: string; mediaId: number; seasons?: number[] | "all" };
    if (requests.some((r) => r.media.tmdbId === b.mediaId && r.status !== 3)) {
      return c.json({ message: "already requested" }, 409);
    }
    const r: Req = {
      id: nextRequest++,
      status: 1,
      createdAt: "2026-12-21T10:00:00.000Z",
      type: b.mediaType,
      media: { tmdbId: b.mediaId, mediaType: b.mediaType, status: 2 },
      seasons: Array.isArray(b.seasons) ? b.seasons.map((n) => ({ seasonNumber: n })) : [],
      requestedBy: { id: actor(c) },
    };
    requests.push(r);
    return c.json(r, 201);
  });
  app.get("/api/v1/request", (c) => {
    // Like a Seerr that ignores `requestedBy`: the player must filter itself.
    return c.json({ pageInfo: { pages: 1 }, results: requests });
  });
  app.get("/api/v1/request/:id", (c) => {
    const r = requests.find((x) => x.id === Number(c.req.param("id")));
    return r ? c.json(r) : c.json({ message: "not found" }, 404);
  });
  app.delete("/api/v1/request/:id", (c) => {
    const i = requests.findIndex((x) => x.id === Number(c.req.param("id")));
    if (i < 0) return c.json({ message: "not found" }, 404);
    requests.splice(i, 1);
    return c.body(null, 204);
  });
  // Seerr 3.5 names the type after the file ending, so a .jpg comes as "image/jpg".
  app.get("/imageproxy/tmdb/t/p/:size/:file", (c) =>
    proxyWorks
      ? c.body("JPEGDATA", 200, { "Content-Type": `image/${c.req.param("file").split(".").pop()}` })
      : c.json({ message: "off" }, 404),
  );

  return {
    app,
    calls,
    users,
    requests,
    permissionsSet,
    titleCalls,
    credits,
    setProxy: (v: boolean) => {
      proxyWorks = v;
    },
    addRequest: (r: Req) => requests.push(r),
    linkAda: (id: number, permissions = 32) => users.push({ id, jellyfinUserId: ADA, permissions, displayName: "ada" }),
  };
}
