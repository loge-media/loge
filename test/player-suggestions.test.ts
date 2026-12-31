// The start page's suggestions (docs/player.md): filled at the first visit, from one's own history afterwards, nothing twice,
// nothing one may not have; and what leaves the player for them, and what it keeps.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { alike, Catalogue, filmSeries } from "../src/player/catalogue.ts";
import { SimilarSchema, type Suggestion, type Suggestions, SuggestionsSchema } from "../src/player/contracts.ts";
import { createLogger } from "../src/player/log.ts";
import { CATALOG_SECRET, CATALOG_URL, meta, poster } from "./fakes/catalogue.ts";
import { harness, hex, IDS, ORIGIN, testSettings, USERS } from "./fakes/jellyfin.ts";

const streaming = { features: ["films", "series", "streaming"] as const, seerr: null, catalog: CATALOG_URL };
const stream = (over = {}) => harness({ ...streaming, features: [...streaming.features], ...over });
type H = ReturnType<typeof harness>;

async function ask(h: H, cookie: string): Promise<Suggestions> {
  const res = await h.get("/api/suggestions", cookie);
  expect(res.status).toBe(200);
  return SuggestionsSchema.parse(await res.json());
}
const all = (s: Suggestions): Suggestion[] => [
  ...s.because.flatMap((b) => b.items),
  ...s.films,
  ...s.series,
  ...s.library,
];
const names = (xs: Suggestion[]) => xs.map((x) => x.name);

const remote = (id: number, tmdb: number, Name: string, over = {}) => ({
  Id: hex(id),
  Name,
  Type: "Movie",
  LocationType: "Remote",
  ProductionYear: 2012,
  CommunityRating: 7.5,
  ImageTags: { Primary: "tagremote1" },
  ProviderIds: { Tmdb: String(tmdb) },
  ...over,
});

describe("the first visit", () => {
  it("is filled with popular titles; the posters come through the player", async () => {
    const h = stream();
    h.jf.state.empty = true;
    const cookie = await h.login();
    const s = await ask(h, cookie);
    expect(s.because).toEqual([]);
    expect(s.films).toHaveLength(12);
    expect(s.series).toHaveLength(6);
    expect(s.pending).toBe(false);
    expect(s.films[0]).toEqual({
      kind: "Movie",
      id: null,
      tmdbId: 3001,
      name: "Popular Film 1",
      year: 2010,
      poster: `/api/suggestions/image/w342/${poster(3001)}`,
      request: false,
    });
    const img = await h.get(s.films[0]?.poster ?? "", cookie);
    expect(img.status).toBe(200);
    expect(img.headers.get("cache-control")).toContain("max-age");
    expect(img.headers.get("content-security-policy")).toContain("sandbox");
    expect(h.tmdbCalls).toEqual([`https://image.tmdb.org/t/p/w342/${poster(3001)}`]);
    expect((await h.get("/api/suggestions/image/w342/..%2Fx.jpg", cookie)).status).toBe(404);
    expect((await h.get("/api/suggestions")).status).toBe(401);
  });

  it("asks the catalogue once for everyone, keeps it over a restart, and says nothing about anyone", async () => {
    const h = stream();
    const ada = await h.login();
    await ask(h, ada);
    const asked = h.catalogue.calls.length;
    await ask(h, ada);
    await ask(h, await h.login("ben"));
    expect(h.catalogue.calls.length).toBe(asked);
    const said = JSON.stringify([h.catalogue.calls, h.catalogue.headers.map((x) => [...x])]);
    for (const u of Object.values(USERS)) {
      expect(said).not.toContain(u.id);
      expect(said).not.toContain(u.name);
    }
    expect(said).not.toContain("jftoken");
    const file = join(h.dir, "catalogue.json");
    expect(readFileSync(file, "utf8")).toContain("Popular Film 1");
    expect(readFileSync(file, "utf8")).not.toContain(CATALOG_SECRET);
    h.advance(13 * 3600_000);
    h.catalogue.state.down = true;
    // old by now and the catalogue is gone: the last lists still show
    expect((await ask(h, ada)).films).toHaveLength(12);
    await vi.waitFor(() => expect(h.log.lines.join("\n")).toContain("catalogue.failed"));
    expect(h.log.lines.join("\n")).not.toContain(CATALOG_SECRET);
  });

  it("a catalogue that fails or refuses leaves the page empty, without an error", async () => {
    for (const how of ["down", "refuse"] as const) {
      const h = stream();
      h.catalogue.state[how] = true;
      h.advance(60_000);
      h.jf.state.empty = true;
      const s = await ask(h, await h.login());
      expect(all(s)).toEqual([]);
      expect(s.pending).toBe(false);
      // and is asked again soon
      h.catalogue.state[how] = false;
      h.advance(11_000);
      expect((await ask(h, await h.login())).films).toHaveLength(12);
    }
  });

  it("leaves out what is not out, not readable, not a film night or for adults", async () => {
    const h = stream();
    const day = (back: number) => new Date(h.now() - back * 86_400_000).toISOString();
    h.catalogue.state.films = [
      meta(1, "Old Enough"),
      meta(2, "In The Cinema", { releaseInfo: "2026" }),
      meta(3, "Out By Now", { releaseInfo: "2026" }),
      meta(4, "Next Year", { releaseInfo: "2028" }),
      meta(5, "무제"),
      meta(6, "No Poster", { poster: null }),
      meta(7, "Night Talk", { genre: ["Talk"] }),
      meta(8, "Not For All", { adult: true }),
      meta(9, "Also Old"),
    ];
    h.catalogue.state.released = { "tmdb:2": day(20), "tmdb:3": day(200) };
    const cookie = await h.login();
    // a day that is not known yet: left out now, there the next time
    await ask(h, cookie);
    await vi.waitFor(
      async () => expect(names((await ask(h, cookie)).films)).toEqual(["Old Enough", "Out By Now", "Also Old"]),
      {
        timeout: 5_000,
      },
    );
  });
});

it("waits for a catalogue that is still starting", async () => {
  const h = stream();
  const sinkless = createLogger({ secrets: () => [], sink: () => undefined });
  let refused = 0;
  const catalogue = new Catalogue({
    dataDir: mkdtempSync(join(tmpdir(), "loge-catalogue-")),
    settings: () => testSettings({ ...streaming, features: ["films", "streaming"] }),
    seerr: () => null,
    fetch: (async (input: string) => {
      if (refused++ < 3) throw new TypeError("fetch failed");
      return h.catalogue.app.fetch(new Request(input));
    }) as typeof fetch,
    now: h.now,
    logger: sinkless,
    startingMs: 1,
  });
  expect(await catalogue.popular("Movie")).toHaveLength(12);
});

describe("after watching", () => {
  it("suggests from one's own history, and nothing seen, begun, shown already or twice", async () => {
    const h = stream();
    h.jf.state.catalogue = [
      remote(0x501, 9001, "Seen Film", {
        Genres: ["Drama"],
        People: [{ Id: hex(0x601), Name: "Dir", Type: "Director" }],
      }),
      remote(0x502, 9002, "By The Same Director"),
      remote(0x503, 3002, "Popular Film 2"),
      remote(0x504, 3003, "Popular Film 3"),
      remote(0x505, 9005, "Early Short", { CommunityRating: 4 }),
      { ...remote(0x506, 4002, "Popular Series 2"), Type: "Series" },
    ];
    h.jf.state.watched.set("ada", [hex(0x501), hex(0x503), hex(0x506)]);
    h.jf.state.begun.add(hex(0x503));
    const s = await ask(h, await h.login());
    expect(s.because.map((b) => b.name)).toEqual(["Seen Film"]);
    const because = names(s.because[0]?.items ?? []);
    expect(because.slice(0, 2)).toEqual(["By The Same Director", "Popular Film 3"]);
    expect(because).toContain("Drama Film 1");
    expect(because).not.toContain("Early Short");
    const shown = names(all(s));
    for (const n of ["Seen Film", "Popular Film 2", "Popular Series 2", "Invented Film", "Streamed Film"]) {
      expect(shown, n).not.toContain(n);
    }
    const ids = all(s).map((x) => `${x.kind}:${x.tmdbId}`);
    expect(new Set(ids).size).toBe(ids.length);

    // Ben has seen none of it, and is not told about Ada.
    const ben = await ask(h, await h.login("ben"));
    expect(ben.because).toEqual([]);
    expect(names(ben.films)).toContain("Popular Film 2");

    // The history is in no file.
    for (const f of readdirSync(h.dir).filter((x) => x.endsWith(".json"))) {
      expect(readFileSync(join(h.dir, f), "utf8"), f).not.toContain("Seen Film");
    }
  });

  it("follows at once: watched just now is gone from the next answer", async () => {
    const h = stream();
    const cookie = await h.login();
    expect(names((await ask(h, cookie)).films)).toContain("Popular Film 1");
    h.jf.state.catalogue = [remote(0x501, 3001, "Popular Film 1")];
    h.jf.state.watched.set("ada", [hex(0x501)]);
    expect(names(all(await ask(h, cookie)))).not.toContain("Popular Film 1");
  });
});

describe("opening", () => {
  it("finds Jellyfin's item by the TMDB id, and drops a title that has none", async () => {
    const h = stream();
    h.jf.state.catalogue = [remote(0x502, 111, "Popular Film 1"), remote(0x501, 3001, "Popular Film 1")];
    const cookie = await h.login();
    await ask(h, cookie);
    const res = await h.get("/api/suggestions/open/film/3001", cookie);
    expect(await res.json()).toEqual({ id: hex(0x501) });
    expect((await h.get("/api/suggestions/open/film/3002", cookie)).status).toBe(404);
    expect(names((await ask(h, cookie)).films)).not.toContain("Popular Film 2");
    for (const bad of ["film/x", "film/-1", "person/3", "film/1.5"]) {
      expect((await h.get(`/api/suggestions/open/${bad}`, cookie)).status, bad).toBe(404);
    }
    // that is Ada's answer; Ben may see more
    expect(names((await ask(h, await h.login("ben"))).films)).toContain("Popular Film 2");
    // only searched: nothing was opened, so nothing new is in Jellyfin
    expect(h.jf.calls.some((c) => c.path === `/Items/${hex(0x501)}`)).toBe(false);
  });

  it("searches once: the next time the item is known, unless Jellyfin has forgotten it", async () => {
    const h = stream();
    h.jf.state.catalogue = [remote(0x501, 3001, "Popular Film 1")];
    const cookie = await h.login();
    await ask(h, cookie);
    const searches = () => h.jf.calls.filter((c) => c.query.has("SearchTerm")).length;
    const open = async () => (await h.get("/api/suggestions/open/film/3001", cookie)).json();
    expect(await open()).toEqual({ id: hex(0x501) });
    expect(await open()).toEqual({ id: hex(0x501) });
    expect(searches()).toBe(1);
    expect(h.jf.calls.some((c) => c.path === `/Items/${hex(0x501)}`)).toBe(false);
    h.jf.state.catalogue = [remote(0x509, 3001, "Popular Film 1")];
    expect(await open()).toEqual({ id: hex(0x509) });
    expect(searches()).toBe(2);
  });

  it("says that the catalogue does not answer, and keeps its address to itself", async () => {
    const h = stream();
    const cookie = await h.login();
    h.catalogue.state.down = true;
    const res = await h.get("/api/suggestions/open/film/777", cookie);
    expect([502, 503]).toContain(res.status);
    expect((await res.text()) + h.log.lines.join("\n")).not.toContain(CATALOG_SECRET);
    expect(h.log.lines.join("\n")).not.toContain("request.error");
  });
});

it("reads the history to its end: a series seen long ago is no suggestion", async () => {
  const h = stream();
  h.jf.state.catalogue = [
    { ...remote(0x505, 4001, "Popular Series 1"), Type: "Series" },
    { ...remote(0x506, 4002, "Popular Series 2"), Type: "Series" },
  ];
  h.jf.state.watched.set("ada", [...Array.from({ length: 1000 }, () => hex(0x505)), hex(0x506)]);
  const series = names((await ask(h, await h.login())).series);
  expect(series).toContain("Popular Series 3");
  expect(series).not.toContain("Popular Series 1");
  expect(series).not.toContain("Popular Series 2");
});

it("Jellyfin fails for the seen films and the seen episodes at once: an error for the page, and none left over", async () => {
  const h = stream();
  const cookie = await h.login();
  // nobody waits for it: Node would end the player with it
  const left: unknown[] = [];
  const note = (err: unknown) => left.push(err);
  process.on("unhandledRejection", note);
  try {
    h.jf.state.listDown = (q) => q.get("Filters") === "IsPlayed" && q.get("SortBy") === "DatePlayed,SortName";
    const before = h.jf.calls.length;
    const res = await h.get("/api/suggestions", cookie);
    expect(res.status).toBe(502);
    const asked = h.jf.calls.slice(before).filter((x) => x.path === "/Items" && h.jf.state.listDown?.(x.query));
    expect(asked.map((x) => x.query.get("IncludeItemTypes")).sort()).toEqual(["Episode", "Movie"]);
    // Node looks for such errors after the microtasks
    await new Promise((r) => setTimeout(r, 20));
    expect(left).toEqual([]);
  } finally {
    process.off("unhandledRejection", note);
  }
  h.jf.state.listDown = null;
  await ask(h, cookie);
});

it("asks for no more lists than AIOStreams answers", async () => {
  vi.useFakeTimers();
  try {
    const at: number[] = [];
    const genres = Array.from({ length: 15 }, (_, i) => `Genre ${i}`);
    const catalogue = new Catalogue({
      dataDir: mkdtempSync(join(tmpdir(), "loge-catalogue-")),
      settings: () => testSettings({ ...streaming, features: ["films", "streaming"] }),
      seerr: () => null,
      fetch: (async (input: string) => {
        if (input.endsWith("/manifest.json")) {
          const extra = [{ name: "genre", options: genres }];
          return Response.json({ catalogs: [{ type: "movie", id: "x.tmdb.top", extra }] });
        }
        at.push(Date.now());
        return Response.json({ metas: [meta(at.length, `Film ${at.length}`)] });
      }) as typeof fetch,
      now: Date.now,
      logger: createLogger({ secrets: () => [], sink: () => undefined }),
    });
    const all = Promise.all(genres.map((g) => catalogue.genre("Movie", g)));
    await vi.advanceTimersByTimeAsync(20_000);
    await all;
    expect(at).toHaveLength(30);
    for (const t of at) expect(at.filter((x) => x >= t && x < t + 5_000).length).toBeLessThanOrEqual(20);
  } finally {
    vi.useRealTimers();
  }
});

describe("more like this", () => {
  const similar = async (h: H, id: string, cookie: string) => {
    const res = await h.get(`/api/suggestions/similar/${id}`, cookie);
    expect(res.status).toBe(200);
    return SimilarSchema.parse(await res.json());
  };
  const seed = () =>
    remote(0x501, 5001, "Drama Film 1", {
      Genres: ["Drama"],
      People: [{ Id: hex(0x601), Name: "Dir", Type: "Director" }],
    });

  it("goes beyond the library, without the title itself or one that cannot be opened", async () => {
    const h = stream();
    h.jf.state.catalogue = [seed(), remote(0x502, 9002, "By The Same Director")];
    const cookie = await h.login();
    const s = await similar(h, hex(0x501), cookie);
    expect(s.pending).toBe(false);
    expect(names(s.items)).toEqual(expect.arrayContaining(["By The Same Director", "Streamed Film", "Drama Film 2"]));
    expect(names(s.items)).not.toContain("Drama Film 1");
    // Jellyfin has no item for it
    expect((await h.get("/api/suggestions/open/film/5002", cookie)).status).toBe(404);
    expect(names((await similar(h, hex(0x501), cookie)).items)).not.toContain("Drama Film 2");
    // kept: only the title itself and the account's limits are read again
    const before = h.catalogue.calls.length;
    await similar(h, hex(0x501), cookie);
    expect(h.catalogue.calls.length).toBe(before);
    expect((await h.get("/api/suggestions/similar/x", cookie)).status).toBe(404);
    expect((await h.get(`/api/suggestions/similar/${hex(0x999)}`, cookie)).status).toBe(404);
  });

  it("starts with the film's own series and its spin-offs, and lets no other series fill the row", async () => {
    const h = stream();
    const part = (n: number) => ({
      name: `Part ${n}`,
      category: "Space Saga Filmreihe",
      url: `stremio:///detail/movie/tmdb:${n}`,
    });
    const space = { genre: ["Drama", "Space"], links: [part(6001), part(6002), part(6003), part(6009)] };
    h.catalogue.state.hits = [
      meta(6001, "Space Saga", space),
      meta(6003, "Space Saga: Last", { ...space, releaseInfo: "2009" }),
      meta(6010, "Rogue: A Space Saga Story", { genre: ["Drama", "Space"], releaseInfo: "2001" }),
      meta(6011, "Funny Space Saga Bricks", { genre: ["Animation", "Family"] }),
      meta(6012, "Unrelated", { genre: ["Drama", "Space"] }),
      meta(6009, "Space Saga: Next", { ...space, releaseInfo: "2028" }),
    ];
    // not among the hits: its name does not have the series' name in it
    h.catalogue.state.films = [meta(6002, "The Second", { ...space, releaseInfo: "2005" })];
    const heroes = [{ name: "Star", category: "Cast" }];
    h.catalogue.state.genre = [
      ...[1, 2, 3, 4].map((n) => meta(5100 + n, `Heroes ${n}`, { links: heroes, imdbRating: "9.0" })),
      ...[1, 2].map((n) => meta(5200 + n, `Other ${n}`)),
    ];
    h.jf.state.catalogue = [remote(0x501, 6001, "Space Saga", { Genres: ["Drama", "Space"] })];
    const got = names((await similar(h, hex(0x501), await h.login())).items);
    expect(got.slice(0, 3)).toEqual(["The Second", "Space Saga: Last", "Rogue: A Space Saga Story"]);
    for (const n of ["Space Saga", "Space Saga: Next", "Funny Space Saga Bricks", "Unrelated"]) {
      expect(got, n).not.toContain(n);
    }
    expect(got.filter((n) => /^(Heroes|Other)/.test(n))).toEqual([
      ...["Heroes 1", "Heroes 2", "Other 1", "Other 2", "Heroes 3", "Heroes 4"],
    ]);
    // what was looked at is in no file
    for (const f of readdirSync(h.dir)) expect(readFileSync(join(h.dir, f), "utf8"), f).not.toContain("Space Saga");
  });

  it("writes down nothing about a series' newest parts, and leaves out what is not at home yet", async () => {
    const h = stream();
    const day = (back: number) => new Date(h.now() - back * 86_400_000).toISOString();
    const part = (n: number) => ({ name: "x", category: "New Saga", url: `stremio:///detail/movie/tmdb:${n}` });
    const links = [part(6101), part(6102), part(6103)];
    h.catalogue.state.hits = [
      meta(6101, "New Saga", { links }),
      meta(6102, "New Saga Two", { links, releaseInfo: "2026" }),
      meta(6103, "New Saga Three", { links, releaseInfo: "2026" }),
      meta(6104, "The New Sagacity"),
    ];
    h.catalogue.state.released = { "tmdb:6102": day(200), "tmdb:6103": day(10) };
    h.jf.state.catalogue = [remote(0x501, 6101, "New Saga", { Genres: ["Drama"] })];
    const got = names((await similar(h, hex(0x501), await h.login())).items);
    expect(got[0]).toBe("New Saga Two");
    expect(got).not.toContain("New Saga Three");
    expect(got).not.toContain("The New Sagacity");
    for (const f of readdirSync(h.dir)) expect(readFileSync(join(h.dir, f), "utf8"), f).not.toMatch(/610[1-4]/);
  });

  it("still knows the series when the lists do not answer", async () => {
    const h = stream();
    const part = (n: number) => ({ name: "x", category: "Old Saga", url: `stremio:///detail/movie/tmdb:${n}` });
    h.catalogue.state.hits = [6201, 6202].map((n) => meta(n, `Old Saga ${n}`, { links: [part(6201), part(6202)] }));
    h.catalogue.state.noManifest = true;
    h.jf.state.catalogue = [remote(0x501, 6201, "Old Saga 6201", { Genres: ["Drama"] })];
    expect(names((await similar(h, hex(0x501), await h.login())).items)).toContain("Old Saga 6202");
  });

  it("knows a film series by its links, in both languages", () => {
    const link = (category: string) => ({ name: "x", category, url: "stremio:///detail/movie/tmdb:5" });
    for (const [said, name] of [
      ["Star Test Collection", "Star Test"],
      ["Star Test Filmreihe", "Star Test"],
      ["Star Test (Reihe)", "Star Test"],
      ["Star Test", "Star Test"],
    ] as const) {
      expect(filmSeries({ id: "tmdb:1", name: "a", links: [link(said)] })).toEqual({ name, parts: [5] });
    }
    const cast = { name: "x", category: "Cast", url: "stremio:///search?search=x" };
    expect(filmSeries({ id: "tmdb:1", name: "a", links: [cast] })).toBeNull();
    expect(alike(["a", "b"], ["b", "c"])).toBeCloseTo(1 / 3);
    expect(alike([], [])).toBe(0);
  });

  it("an episode is answered with what goes with its series", async () => {
    const h = stream();
    const s = await similar(h, IDS.episode, await h.login());
    expect(h.jf.calls.some((c) => c.path === `/Items/${IDS.series}/Similar`)).toBe(true);
    expect(names(s.items)).not.toContain("Invented Series");
  });

  it("an account with an age limit gets its library only", async () => {
    const h = stream();
    h.jf.state.policy = { MaxParentalRating: 12 };
    h.jf.state.catalogue = [seed()];
    const s = await similar(h, hex(0x501), await h.login());
    expect(names(s.items)).toEqual(["Streamed Film"]);
  });
});

describe("who may see what", () => {
  const server = { features: ["films", "series", "requests"] as ("films" | "series" | "requests")[] };
  const profile = (requests: boolean) => [
    { userId: USERS.ada.id, name: "ada", lock: "password" as const, requests, keep: false },
  ];

  it("without streaming, titles outside the library can only be asked for, by those who may", async () => {
    const h = harness({ ...server, profiles: profile(true) });
    const s = await ask(h, await h.login());
    expect(names(s.films)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `Wanted movie ${n}`));
    expect(s.films.every((x) => x.request && x.id === null)).toBe(true);
    // read with the key's own rights: no user of Seerr is named, none is made
    const calls = h.seerr.calls.filter((c) => /discover|recommendations/.test(c.path));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.apiUser === null)).toBe(true);
    expect(h.seerr.calls.some((c) => c.path.includes("import"))).toBe(false);
  });

  it("a title someone asked for is not offered again, until they withdraw", async () => {
    const h = harness(server);
    const cookie = await h.login();
    const wanted = (await ask(h, cookie)).films[0] as Suggestion;
    const made = await h.post("/api/requests", { mediaType: "movie", tmdbId: wanted.tmdbId }, cookie);
    expect(made.status).toBe(200);
    expect(all(await ask(h, cookie)).map((x) => x.tmdbId)).not.toContain(wanted.tmdbId);
    const { request } = (await made.json()) as { request: { id: number } };
    const headers = { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" };
    expect((await h.request(`/api/requests/${request.id}`, { method: "DELETE", headers })).status).toBe(200);
    expect((await ask(h, cookie)).films[0]).toEqual(wanted);
  });

  it("a profile that may add nothing gets only what it can play", async () => {
    const h = harness({ ...server, profiles: profile(false) });
    h.jf.state.watched.set("ada", [IDS.film]);
    const s = await ask(h, await h.login());
    expect(all(s).every((x) => x.id !== null && !x.request)).toBe(true);
    expect(s.films).toEqual([]);
    expect(h.seerr.calls.some((c) => /discover|recommendations/.test(c.path))).toBe(false);
  });

  it("an account with an age limit gets nothing Jellyfin could not judge", async () => {
    for (const policy of [{ MaxParentalRating: 12 }, { BlockedTags: ["x"] }, { BlockUnratedItems: ["Movie"] }]) {
      const h = stream();
      h.jf.state.policy = policy;
      const cookie = await h.login();
      expect(all(await ask(h, cookie)).every((x) => x.id !== null)).toBe(true);
      expect((await h.get("/api/suggestions/open/film/3001", cookie)).status).toBe(404);
    }
  });

  it("a limit set later counts at once, for what was found before it, too", async () => {
    const h = stream();
    h.jf.state.catalogue = [remote(0x501, 9001, "Seen Film", { Genres: ["Drama"] })];
    h.jf.state.watched.set("ada", [hex(0x501)]);
    const cookie = await h.login();
    expect((await ask(h, cookie)).because[0]?.items.some((x) => x.id === null)).toBe(true);
    h.jf.state.policy = { MaxParentalRating: 12 };
    expect(all(await ask(h, cookie)).every((x) => x.id !== null)).toBe(true);
  });
});

it("with streaming and requests, what people recommend comes first and plays", async () => {
  const h = harness({ features: ["films", "series", "streaming", "requests"], catalog: CATALOG_URL });
  h.jf.state.catalogue = [remote(0x501, 9001, "Seen Film", { Genres: ["Drama"] })];
  h.jf.state.watched.set("ada", [hex(0x501)]);
  const s = await ask(h, await h.login());
  expect(s.because[0]?.items[0]).toMatchObject({ name: "Wanted movie 1", id: null, request: false });
});
