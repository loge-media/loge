// Browse, detail, search and play through the player, and the `/jf/` pass-through: nothing Jellyfin keeps to itself
// (paths, tokens, its own address) may reach the browser, and only the allowlisted media paths reach Jellyfin.
import { describe, expect, it, vi } from "vitest";
import { api } from "../player/src/lib/api.ts";
import {
  HomeSchema,
  ItemDetailSchema,
  LibraryPageSchema,
  NextEpisodeSchema,
  PlayResponseSchema,
  PublicConfigSchema,
  SearchSchema,
} from "../src/player/contracts.ts";
import {
  type Dto,
  DtoSchema,
  dedupeByProvider,
  episodeAfter,
  originalLanguage,
  streamBitrate,
  toCard,
  toVersions,
  videoTranscodeLikely,
} from "../src/player/jellyfin-map.ts";
import { cleanQuery, matchMedia, mediaUrl, stripPlaylist, stripToken } from "../src/player/media-paths.ts";
import { streamExt } from "../src/player/routes/media.ts";
import { harness, hex, IDS, LOCAL_PATH, SECRET_PATH, USERS } from "./fakes/jellyfin.ts";

/** Every string anywhere in a JSON value. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      strings(x, out);
    }
  }
  return out;
}

/** Nothing secret in an answer: no path, no token, no Jellyfin address, no Path key. */
function expectClean(body: unknown, tokens: Iterable<string>) {
  const all = strings(body);
  const text = JSON.stringify(body);
  for (const t of tokens) expect(text).not.toContain(t);
  expect(text).not.toContain(SECRET_PATH);
  expect(text).not.toContain("SECRETDEBRIDKEY");
  expect(text).not.toContain(LOCAL_PATH);
  expect(text).not.toContain("/srv/media");
  expect(text).not.toContain("jellyfin.test");
  expect(text).not.toMatch(/ApiKey|api_key/i);
  expect(all).not.toContain("Path");
  expect(all).not.toContain("ServerId");
  for (const s of all) if (/^(https?:)?\/\//.test(s)) throw new Error(`absolute address in answer: ${s}`);
}

const profile = { Name: "test", MaxStreamingBitrate: 1, DirectPlayProfiles: [] };

describe("the episode after another one", () => {
  const ep = (n: number, season: number, episode: number, extra: Record<string, unknown> = {}) => ({
    Id: hex(0x9e00 + n),
    Name: `Part ${n}`,
    Type: "Episode",
    SeriesId: IDS.series,
    ParentIndexNumber: season,
    IndexNumber: episode,
    LocationType: "FileSystem",
    ...extra,
  });

  it("goes on through the seasons and says when there is none, for who may see the series", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.library = [ep(2, 1, 2), ep(3, 2, 1)];
    const nextOf = async (id: string) => {
      const res = await h.get(`/api/series/${IDS.series}/next?episode=${id}`, cookie);
      expect(res.status).toBe(200);
      const body = NextEpisodeSchema.parse(await res.json());
      expectClean(body, h.jf.tokens.keys());
      return body.next;
    };
    expect(await nextOf(IDS.episode)).toMatchObject({ id: hex(0x9e02), season: 1, episode: 2 });
    expect(await nextOf(hex(0x9e02))).toMatchObject({ id: hex(0x9e03), season: 2, episode: 1 });
    expect(await nextOf(hex(0x9e03))).toBeNull();
    // many specials in between
    h.jf.state.library = [...Array.from({ length: 60 }, (_, i) => ep(100 + i, 0, i + 1)), ep(3, 2, 1)];
    expect(await nextOf(IDS.episode)).toMatchObject({ id: hex(0x9e03) });
    // of another series, or gone
    expect(await nextOf(hex(0x9eff))).toBeNull();
    expect((await h.get(`/api/series/${IDS.series}/next?episode=../x`, cookie)).status).toBe(404);
    expect((await h.get(`/api/series/${IDS.series}/next?episode=${IDS.episode}`)).status).toBe(401);
  });

  it("leaves out specials, what is missing or not out yet, and the same episode as another file", () => {
    const now = Date.parse("2026-12-27T12:00:00Z");
    const next = (...list: ReturnType<typeof ep>[]) => episodeAfter(list as Dto[], hex(0x9e01), now)?.Name;
    const first = ep(1, 1, 1);
    expect(next(first, ep(2, 1, 1), ep(3, 0, 4), ep(4, 1, 2, { LocationType: "Virtual" }), ep(5, 1, 3))).toBe("Part 5");
    expect(next(first, ep(2, 1, 2, { PremiereDate: "2027-01-03T00:00:00Z" }))).toBeUndefined();
    expect(next(first, ep(2, 1, 2, { PremiereDate: "2026-12-20T00:00:00Z" }))).toBe("Part 2");
    // from one special to the next
    expect(next(ep(1, 0, 1), ep(2, 1, 1), ep(3, 0, 2))).toBe("Part 3");
    // files without numbers are not all the same one
    const bare = { ParentIndexNumber: null, IndexNumber: null };
    expect(next(ep(1, 1, 1, bare), ep(2, 1, 2, bare))).toBe("Part 2");
  });
});

describe("browse", () => {
  it("home, library, detail, episodes and search map to the contract and leak nothing", async () => {
    const h = harness();
    const cookie = await h.login();
    const answers: unknown[] = [];
    for (const path of [
      "/api/home",
      "/api/library/films?sort=name&start=0",
      "/api/library/series",
      `/api/items/${IDS.film}`,
      `/api/items/${IDS.streamFilm}`,
      `/api/items/${IDS.series}`,
      `/api/series/${IDS.series}/episodes?season=${IDS.season}`,
      "/api/search?q=invented",
    ]) {
      const res = await h.get(path, cookie);
      expect(res.status, path).toBe(200);
      answers.push(await res.json());
    }
    for (const a of answers) expectClean(a, h.jf.tokens.keys());
    const [home, films, series, detail, stream, show, , search] = answers;
    HomeSchema.parse(home);
    LibraryPageSchema.parse(films);
    // Gelato's copy of the series and the local one are shown once (the one with more episodes).
    expect(LibraryPageSchema.parse(series).items.map((x) => x.id)).toEqual([IDS.series]);

    const d = ItemDetailSchema.parse(detail);
    expect(d.poster).toBe(`/jf/Items/${IDS.film}/Images/Primary?tag=tagprimary1`);
    expect(d.originalLanguage).toBe("de");
    expect(d.tmdbId).toBe(1234);
    expect(d.versions).toHaveLength(1);
    expect(d.versions[0]).toMatchObject({ origin: "local", height: 1080, hdr: null, videoCodec: "h264", sizeGb: 4.2 });
    expect(d.versions[0]?.languages).toEqual(["de", "en"]);
    expect(d.versions[0]?.audio[0]).toMatchObject({ language: "de", channels: 6, isDefault: true, title: "Main" });
    expect(d.versions[0]?.subtitles.map((t) => [t.language, t.isText, t.isForced])).toEqual([
      ["en", true, false],
      ["fr", false, true],
    ]);
    expect(d.people.map((p) => [p.kind, p.role])).toEqual([
      ["actor", "Hero"],
      ["director", "Director"],
    ]);

    const st = ItemDetailSchema.parse(stream);
    expect(st.streamOnly).toBe(true);
    expect(st.originalLanguage).toBeNull();
    expect(st.versions[0]).toMatchObject({
      origin: "stream",
      name: "2160p WEB-DL DV HDR10 🇬🇧 🇩🇪 18.4 GB",
      height: 2160,
      hdr: "DV",
      sizeGb: 18.4,
      languages: ["en", "de"],
    });

    const sh = ItemDetailSchema.parse(show);
    expect(sh.seasons).toEqual([{ id: IDS.season, name: "Season 1", index: 1, played: false }]);
    expect(sh.playTarget).toMatchObject({ id: IDS.episode, season: 1, episode: 1 });
    expect(sh.versions).toEqual([]);

    const s = SearchSchema.parse(search);
    expect(s.library.map((x) => x.id)).toContain(IDS.film);
    expect(s.library.map((x) => x.id)).not.toContain(IDS.streamFilm);
    expect(s.catalog.map((x) => x.id)).toContain(IDS.streamFilm);
    const searches = h.jf.calls.filter((c) => c.path === "/Items" && c.query.has("SearchTerm"));
    expect(searches.map((c) => c.query.get("SearchTerm")).sort()).toEqual(["invented", "local:invented"]);

    // Only the user's own token, as a header.
    for (const c of h.jf.calls.filter((x) => x.path !== "/Users/AuthenticateByName")) {
      expect(c.headers.get("authorization"), c.path).toMatch(/Token="jftoken/);
      expect(c.headers.get("cookie")).toBeNull();
    }
  });

  it("an episode's original language is its series', which the file's tracks need not say", async () => {
    const h = harness();
    const cookie = await h.login();
    const [series, episode, id] = [hex(0x9a1), hex(0x9a2), hex(0x9a3)];
    const MediaStreams = ["eng", "jpn"].map((Language, i) => ({ Type: "Audio", Index: i + 1, Language }));
    // Jellyfin 12 names it for the series only; `DefaultAudioStreamIndex` is what this user picked last
    const show: Record<string, unknown> = { Id: series, Type: "Series", Name: "Invented Show", OriginalLanguage: "ja" };
    const source = { Id: id, Protocol: "File", DefaultAudioStreamIndex: 1, MediaStreams };
    h.jf.state.catalogue = [
      show,
      {
        Id: episode,
        Type: "Episode",
        Name: "One",
        LocationType: "FileSystem",
        SeriesId: series,
        MediaSources: [source],
      },
    ];
    /** What the page is told, whichever track this user picked last. */
    const original = async () => {
      const seen = [];
      for (const picked of [1, 2]) {
        source.DefaultAudioStreamIndex = picked;
        const res = await h.get(`/api/items/${episode}`, cookie);
        expect(res.status).toBe(200);
        seen.push(ItemDetailSchema.parse(await res.json()).originalLanguage);
      }
      return seen;
    };
    expect(await original()).toEqual(["ja", "ja"]);
    // a series that does not answer is no reason to show no episode
    h.jf.state.hidden.add(`ada:${series}`);
    expect(await original()).toEqual(["en", "en"]);
    // an older Jellyfin does not have the field
    h.jf.state.hidden.clear();
    delete show.OriginalLanguage;
    expect(await original()).toEqual(["en", "en"]);
  });

  it("without streaming, search is one plain library search and the catalogue stays empty", async () => {
    const h = harness({ features: ["films", "series"] });
    const cookie = await h.login();
    const s = SearchSchema.parse(await (await h.get("/api/search?q=invented", cookie)).json());
    expect(s.catalog).toEqual([]);
    const searches = h.jf.calls.filter((c) => c.query.has("SearchTerm"));
    expect(searches.map((c) => c.query.get("SearchTerm"))).toEqual(["invented"]);
    const detail = ItemDetailSchema.parse(await (await h.get(`/api/items/${IDS.film}`, cookie)).json());
    expect(detail.tmdbId).toBeNull();
    // Without `keep` a favourite is a plain Jellyfin favourite, and it still works.
    expect((await h.post(`/api/items/${IDS.film}/favorite`, { on: true }, cookie)).status).toBe(200);
    expect(h.jf.state.favorite.has(IDS.film)).toBe(true);
  });

  it("features gate the libraries", async () => {
    const h = harness({ features: ["series"] });
    const cookie = await h.login();
    expect((await h.get("/api/library/films", cookie)).status).toBe(404);
    expect((await h.get("/api/library/series", cookie)).status).toBe(200);
    const home = HomeSchema.parse(await (await h.get("/api/home", cookie)).json());
    expect(home.latestFilms).toEqual([]);
    expect(h.jf.calls.some((c) => c.path === "/Items/Latest")).toBe(false);
  });

  it("checks ids before calling Jellyfin, and needs a session", async () => {
    const h = harness();
    expect((await h.get(`/api/items/${IDS.film}`)).status).toBe(401);
    const cookie = await h.login();
    const before = h.jf.calls.length;
    for (const path of [
      "/api/items/..%2F..%2FSystem%2FInfo",
      "/api/items/not-an-id",
      `/api/items/${IDS.film}x`,
      `/api/series/${IDS.series}/episodes?season=../x`,
      "/api/library/music",
    ]) {
      expect((await h.get(path, cookie)).status, path).toBe(404);
    }
    expect(h.jf.calls.length).toBe(before);
  });

  it("a 401 from Jellyfin on any route ends the session", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.tokens.clear();
    const res = await h.get("/api/home", cookie);
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()[0]).toMatch(/Max-Age=0/);
    expect((await h.get("/api/auth/me", cookie)).status).toBe(401);
  });

  it("an upstream outage is 502 naming Jellyfin, not a sign-out", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.setDown(true);
    const res = await h.get("/api/home", cookie);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "upstream-error", upstream: "jellyfin" });
    h.jf.setDown(false);
    expect((await h.get("/api/home", cookie)).status).toBe(200);
  });
});

describe("mapping", () => {
  it("dedupes by provider id, preferring more episodes, then the local copy", () => {
    const d = (Id: string, LocationType: string, n: number) =>
      DtoSchema.parse({ Id, Type: "Series", LocationType, ProviderIds: { Tmdb: "1" }, RecursiveItemCount: n });
    expect(dedupeByProvider([d(hex(1), "Remote", 3), d(hex(2), "FileSystem", 10)]).map((x) => x.Id)).toEqual([hex(2)]);
    expect(dedupeByProvider([d(hex(1), "Remote", 5), d(hex(2), "FileSystem", 5)]).map((x) => x.Id)).toEqual([hex(2)]);
    const film = DtoSchema.parse({ Id: hex(3), Type: "Movie", ProviderIds: { Tmdb: "1" } });
    expect(dedupeByProvider([d(hex(1), "Remote", 3), film])).toHaveLength(2);
  });

  it("drops image tags and ids the pass-through would refuse", () => {
    const card = toCard(DtoSchema.parse({ Id: "../x", Type: "Movie", ImageTags: { Primary: "a/b" } }));
    expect(card.poster).toBeNull();
    const bad = toCard(DtoSchema.parse({ Id: hex(1), Type: "Movie", ImageTags: { Primary: "a?b=c" } }));
    expect(bad.poster).toBeNull();
    expect(toCard(DtoSchema.parse({ Id: hex(1), Type: "Movie" })).name).toBe("");
  });

  describe("original language", () => {
    const audio = (Index: number, Language: string | null, over: object = {}) => ({
      ...{ Type: "Audio", Index, Language },
      ...over,
    });
    const file = (MediaStreams: object[], over: object = {}) => ({
      Id: hex(3),
      Protocol: "File",
      MediaStreams,
      ...over,
    });
    const of = (OriginalLanguage: string | null | undefined, ...MediaSources: object[]) =>
      originalLanguage(
        DtoSchema.parse({ Id: hex(1), Type: "Movie", LocationType: "FileSystem", OriginalLanguage, MediaSources }),
      );
    const two = [audio(1, "eng"), audio(2, "ita")];

    it("is the one Jellyfin names, whatever the file's tracks say", () => {
      expect(of("it", file(two, { DefaultAudioStreamIndex: 1 }))).toBe("it");
      expect(of("it", file([audio(1, "eng", { IsDefault: true }), audio(2, "ita")]))).toBe("it");
      // nobody knows yet what a stream has
      expect(of("ja", { Id: hex(2), Protocol: "Http" })).toBe("ja");
      expect(of("ja")).toBe("ja");
      expect(of("ja", file([audio(1, null)]))).toBe("ja");
    });

    it("stays the same whatever this user picked last, also without a default track", () => {
      // Jellyfin reports the track the user picked last as `DefaultAudioStreamIndex`
      for (const named of [undefined, "it"]) {
        const seen = [1, 2].map((DefaultAudioStreamIndex) => of(named, file(two, { DefaultAudioStreamIndex })));
        expect(seen).toEqual(named ? ["it", "it"] : ["en", "en"]);
      }
    });

    it("comes from the default track of a local file where Jellyfin names none (before version 12)", () => {
      const stream = { Id: hex(2), Protocol: "Http", MediaStreams: [audio(1, "jpn", { IsDefault: true })] };
      expect(of(undefined, stream, file([audio(1, "eng"), audio(2, "ita", { IsDefault: true })]))).toBe("it");
      expect(of(null, stream, file(two))).toBe("en");
      expect(of(undefined)).toBeNull();
    });

    it("comes from the file where that is only dubbed, so that a stream does not go before it", () => {
      expect(of("ja", file([audio(1, "eng"), audio(2, "ita", { IsDefault: true })]))).toBe("it");
      expect(of("ja", file([audio(1, "eng"), audio(2, "jpn", { Title: "Commentary" })]))).toBe("en");
      expect(of("ja", file(two), file([audio(1, "jpn")]))).toBe("ja");
    });

    it("reads what the metadata providers write", () => {
      const named = ["JPN", "jpn,eng", "Japanese", "cn", "pt-BR", "xx", "", "Klingon"].map((l) => of(l));
      expect(named).toEqual(["ja", "ja", "ja", "zh", "pt", null, null, null]);
    });
  });

  it("takes the file's default track, not the audio this user picked last (Jellyfin remembers it per user)", () => {
    const item = DtoSchema.parse({
      Id: hex(1),
      Type: "Movie",
      LocationType: "FileSystem",
      MediaSources: [
        {
          Id: hex(3),
          Protocol: "File",
          // the user switched to German once; Jellyfin now reports that track as the default for them
          DefaultAudioStreamIndex: 2,
          MediaStreams: [
            { Type: "Audio", Index: 1, Language: "eng", IsDefault: true },
            { Type: "Audio", Index: 2, Language: "ger" },
          ],
        },
      ],
    });
    expect(originalLanguage(item)).toBe("en");
  });

  it("knows a file from the debrid account by its title and year (a sequel started, 2026-12-25)", () => {
    // the texts are what AIOStreams writes for such files (scripts/smoke-streams.ts)
    const own = (english: string) => `📌 In your account 🔍Account \n🔎 Found by title: ${english}`;
    const unsure = (line: string, over: Record<string, unknown> = {}, from = own("Harbor")) =>
      toVersions(
        DtoSchema.parse({
          ...{ Id: hex(1), Type: "Movie", LocationType: "Remote", Name: "Harbor", ProductionYear: 2003, ...over },
          MediaSources: [{ Id: hex(2), Protocol: "Http", Name: `🚀 FHD\n${line} \n📦 5 GB \n⚡Ready (TB) ${from} ` }],
        }),
      )[0]?.unsure;
    const sure = (line: string, over?: Record<string, unknown>, from?: string) => unsure(line, over, from) === false;

    expect(sure("🎬 Harbor (2003)")).toBe(true);
    expect(sure("🎬 Harbor (2004)")).toBe(true); // a year off
    expect(sure("🎬 Harbor German (2003)")).toBe(true);
    // a name the film is not known by, though the year is right: a translation, or another film of that year
    for (const line of ["Der Hafen (2003)", "The Lights (2003)", "Lights Of Harbor (2003)"])
      expect(unsure(`🎬 ${line}`), line).toBe(true);
    expect(unsure("🎬 Der Hafen (2004)")).toBe(true);
    // sequels, a remake, a film with a longer name, no year, a pack
    for (const line of ["Harbor 2 (2004)", "Harbor Ii (2003)", "Harbor Chapter 2 (2004)", "Harbor Low Tide (2004)"])
      expect(unsure(`🎬 ${line}`), line).toBe(true);
    for (const line of ["Harbor (2021)", "Harbor Lights (2003)", "Harbor", "Grp-harbor", "Harbor (2003-2007)"])
      expect(unsure(`🎬 ${line}`), line).toBe(true);
    expect(unsure("")).toBe(true);

    // numbers that belong to the title
    expect(sure("🎬 Harbor Ii (2006)", { Name: "Harbor 2", ProductionYear: 2006 })).toBe(true);
    expect(sure("🎬 Harbor 2049 (2017)", { Name: "Harbor 2049", ProductionYear: 2017 })).toBe(true);
    expect(unsure("🎬 Harbor 2049", { Name: "Harbor 2049", ProductionYear: 2017 })).toBe(true);
    expect(sure("🎬 1934 (2019)", { Name: "1934", ProductionYear: 2019 })).toBe(true);
    // punctuation and accents; the server's language is not the file's
    expect(sure("🎬 Harbor Low Tide (2006)", { Name: "Harbor: Low Tide", ProductionYear: 2006 })).toBe(true);
    const german = { Name: "Der Hafen", OriginalTitle: "Hárbor", ProductionYear: 2003 };
    expect(sure("🎬 Harbor (2004)", german)).toBe(true);
    expect(sure("🎬 Der Hafen German (2003)", german)).toBe(true);
    // a film whose name is a part of the title
    expect(unsure("🎬 Harbor (2003)", { Name: "The Lights of Harbor" }, own("The Lights of Harbor"))).toBe(true);
    expect(unsure("🎬 Harbor 2 (2003)", german)).toBe(true);
    // Jellyfin has no year: only the very title counts
    expect(sure("🎬 Harbor (2003)", { ProductionYear: null })).toBe(true);
    expect(unsure("🎬 Der Hafen (2003)", { ProductionYear: null })).toBe(true);

    // the first part is the film, also when only one of the names says so; another part is not, whatever the year
    for (const line of ["Harbor 1", "Harbor I", "Harbor Chapter One", "Harbor Teil 1", "Harbor Vol 1"])
      expect(sure(`🎬 ${line} (2003)`), line).toBe(true);
    const parts = (n: string) => ({ Name: `Harbor: Vol. ${n}`, ProductionYear: 2003 });
    expect(sure("🎬 Harbor Volume 1 (2003)", parts("I"))).toBe(true);
    expect(sure("🎬 Harbor (2003)", parts("I"))).toBe(true);
    expect(unsure("🎬 Harbor Vol Ii (2003)", parts("I"))).toBe(true);
    expect(unsure("🎬 Harbor Vol I (2003)", parts("II"), own("Harbor: Vol. II"))).toBe(true);
    expect(unsure("🎬 Der Hafen 2 (2003)")).toBe(true);
    // two films of a series in one year
    const low = { Name: "Harbor: Low Tide", ProductionYear: 2003 };
    expect(unsure("🎬 Harbor High Tide (2003)", low, own("Harbor: Low Tide"))).toBe(true);
    // the English title, which Jellyfin does not have
    const hafen = { Name: "Der Hafen", OriginalTitle: "Le Port", ProductionYear: 2003 };
    expect(sure("🎬 The Harbor Lights (2004)", hafen, own("The Harbor: Lights"))).toBe(true);
    expect(unsure("🎬 The Harbor Lights (2004)", hafen)).toBe(true);
    // ways to write a name; the year of a new cut
    const hafen2 = { Name: "Häfen", ProductionYear: 2003 };
    expect(sure("🎬 Haefen (2004)", hafen2)).toBe(true);
    expect(sure("🎬 Har-bor (2003)")).toBe(true);
    expect(sure("🎬 Harbor 2003 (2021)")).toBe(true);

    // AIOStreams saw something in the names that is not in the text, such as a folder with two films
    expect(unsure("🎬 Disc B (2003)", {}, `${own("Harbor")}\n❔ May be another film`)).toBe(true);
    // the text from before "Found by title", which Jellyfin still has for a while
    expect(unsure("🎬 Harbor 2 (2004)", {}, "📌 Library 🔍Account")).toBe(true);
    expect(sure("🎬 Harbor (2003)")).toBe(true);

    // the other add-ons were asked for this very film, also when its file is in the account; an episode is checked in
    // AIOStreams
    expect(unsure("🎬 Harbor 2 (2004)", {}, "🔍Public")).toBe(false);
    expect(unsure("🎬 Harbor", {}, "📌 In your account 🔍Public")).toBe(false);
    expect(unsure("🎬 Harbor 2 (2004)", { Type: "Episode" })).toBe(false);
  });

  it("counts a film by its height where it is narrower than 16:9, by its width where it is wider", () => {
    const height = (Width: number, Height?: number) =>
      toVersions(
        DtoSchema.parse({
          Id: hex(1),
          Type: "Movie",
          LocationType: "FileSystem",
          MediaSources: [
            {
              Id: hex(2),
              Protocol: "File",
              Name: "Harbor",
              MediaStreams: [{ Type: "Video", Index: 0, Width, Height }],
            },
          ],
        }),
      )[0]?.height;
    // 4:3, also cropped a little, and 1.66:1
    expect([height(1440, 1080), height(1424, 1064), height(960, 720), height(2880, 2160)]).toEqual([
      1080, 1080, 720, 2160,
    ]);
    expect(height(1792, 1080)).toBe(1080);
    // wider than 16:9
    expect([height(1920, 800), height(3840, 1600), height(2560, 1072), height(1280, 536)]).toEqual([
      1080, 2160, 1440, 720,
    ]);
    // DVDs, held upright, and without a height
    expect([height(720, 576), height(720, 480), height(1080, 1920), height(1920)]).toEqual([576, 480, 1080, 1080]);
  });

  it("says what a file needs: from Jellyfin for a file on the server, from its name for a stream", () => {
    const rate = (item: Record<string, unknown>, source: Record<string, unknown>) =>
      toVersions(DtoSchema.parse({ Id: hex(1), Type: "Movie", ...item, MediaSources: [{ Id: hex(2), ...source }] }))[0]
        ?.bitrate;
    const hour = 36_000_000_000;
    const local = { LocationType: "FileSystem", RunTimeTicks: hour };
    expect(rate(local, { Protocol: "File", Name: "Harbor", Bitrate: 9_500_000, Size: 1e9 })).toBe(9_500_000);
    expect(rate(local, { Protocol: "File", Name: "Harbor", Size: 900_000_000, RunTimeTicks: hour })).toBe(2_000_000);
    const remote = { LocationType: "Remote", RunTimeTicks: hour };
    expect(rate(remote, { Protocol: "Http", Name: "💿 HD\n📦 1 GB 📊 2.1 Mbps", Bitrate: 90_000_000 })).toBe(2_100_000);
    expect(rate(remote, { Protocol: "Http", Name: "Harbor 720p 0.9 GB" })).toBe(2_000_000);
    expect(rate(remote, { Protocol: "Http", Name: "Harbor 720p" })).toBeNull();
  });

  it("a file that needs more than the cap is converted, not copied", () => {
    const source = DtoSchema.parse({
      Id: hex(1),
      MediaSources: [
        {
          ...{ Id: hex(2), Name: "Harbor", Bitrate: 10_000_000 },
          TranscodingUrl: "/videos/x/master.m3u8?VideoBitrate=1800000&TranscodeReasons=ContainerBitrateExceedsLimit",
        },
      ],
    }).MediaSources?.[0];
    if (!source) throw new Error("no source");
    expect(videoTranscodeLikely(source)).toBe(true);
    expect(streamBitrate(source, true)).toBe(1_800_000);
  });

  it("shows a file's name without what it was found for", () => {
    const Name = "🚀 FHD\n🎬 Der Hafen (2003) \n🔎 Found by title: The French Harbor\n❔ May be another film";
    const item = { Id: hex(1), Type: "Movie", LocationType: "Remote", MediaSources: [{ Id: hex(2), Name }] };
    const [v] = toVersions(DtoSchema.parse(item));
    expect(v?.name).toBe("FHD 🎬 Der Hafen (2003)");
    expect(v?.languages).toEqual([]);
  });

  it("has no version for a title nobody has a stream of, though Jellyfin lists the title as its own source", () => {
    const source = { Id: hex(1), Protocol: "File", IsRemote: false, MediaStreams: [] };
    const item = { Id: hex(1), Type: "Movie", LocationType: "Virtual", MediaSources: [source] };
    expect(toVersions(DtoSchema.parse(item))).toEqual([]);
  });

  it("picks a stream extension the pass-through accepts", () => {
    expect(streamExt("mkv")).toBe("mkv");
    expect(streamExt("mov,mp4,m4a,3gp,3g2,mj2")).toBe("mp4");
    expect(streamExt("matroska,webm")).toBe("mkv");
    expect(streamExt("mpegts")).toBe("ts");
    expect(streamExt("flv")).toBeNull();
    expect(streamExt(null)).toBeNull();
  });
});

describe("play", () => {
  it("direct play: a relative /jf/ stream address, and both MediaSourceId and stream indexes go to Jellyfin", async () => {
    const h = harness();
    const cookie = await h.login();
    const res = await h.post(
      `/api/items/${IDS.film}/play`,
      { mediaSourceId: IDS.source, audioIndex: 2, subtitleIndex: 3, profile, maxBitrate: 20_000_000 },
      cookie,
    );
    expect(res.status).toBe(200);
    const body = PlayResponseSchema.parse(await res.json());
    expectClean(body, h.jf.tokens.keys());
    expect(body.method).toBe("DirectPlay");
    expect(body.hls).toBe(false);
    const url = new URL(body.url, "http://x");
    expect(url.pathname).toBe(`/jf/Videos/${IDS.film}/stream.mkv`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      static: "true",
      mediaSourceId: IDS.source,
      playSessionId: "c".repeat(32),
    });
    expect(url.searchParams.get("deviceId")).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(body.subtitles[0]?.url).toBe(`/jf/Videos/${IDS.film}/${IDS.source}/Subtitles/3/Stream.vtt`);
    expect(body.subtitles[1]?.url).toBeNull();
    expect(body.audioIndex).toBe(2);
    expect(matchMedia(url.pathname, url.search.slice(1))).toBeDefined();
    expect(h.jf.state.playbackBodies[0]).toMatchObject({
      MediaSourceId: IDS.source,
      AudioStreamIndex: 2,
      SubtitleStreamIndex: 3,
      MaxStreamingBitrate: 20_000_000,
      EnableDirectPlay: true,
      EnableDirectStream: true,
      EnableTranscoding: true,
      AutoOpenLiveStream: true,
      DeviceProfile: profile,
    });
  });

  it("HLS: the TranscodingUrl below /jf/ without ApiKey", async () => {
    const h = harness();
    const cookie = await h.login();
    const res = await h.post(
      `/api/items/${IDS.streamFilm}/play`,
      { mediaSourceId: IDS.streamSource, subtitleIndex: -1, profile, maxBitrate: 8_000_000 },
      cookie,
    );
    expect(res.status).toBe(200);
    const body = PlayResponseSchema.parse(await res.json());
    expectClean(body, h.jf.tokens.keys());
    expect(body.hls).toBe(true);
    expect(body.method).toBe("Transcode");
    expect(body.remote).toBe(true);
    expect(body.bitrate).toBe(6_192_000);
    expect(body.url.startsWith(`/jf/videos/${IDS.streamFilm}/master.m3u8?`)).toBe(true);
    expect(body.url).not.toMatch(/ApiKey/i);
    expect(body.url).toContain("VideoCodec=h264");
  });

  it("a version without a playable source is 422 version-unavailable", async () => {
    const h = harness();
    const cookie = await h.login();
    const res = await h.post(
      `/api/items/${IDS.deadFilm}/play`,
      { mediaSourceId: hex(0x999), subtitleIndex: -1, profile, maxBitrate: 8_000_000 },
      cookie,
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "version-unavailable" });
  });

  it("plays the version asked for, whatever the id's spelling, and never another one", async () => {
    const h = harness();
    const cookie = await h.login();
    const play = (mediaSourceId: string) =>
      h.post(
        `/api/items/${IDS.film}/play`,
        { mediaSourceId, subtitleIndex: -1, profile, maxBitrate: 8_000_000 },
        cookie,
      );
    const s = IDS.source.toUpperCase();
    const dashed = `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
    const same = await play(dashed);
    expect(same.status).toBe(200);
    expect(PlayResponseSchema.parse(await same.json()).mediaSourceId).toBe(IDS.source);
    // Jellyfin answers with its only source for an id it does not know; that is not the version asked for.
    const unknown = await play(hex(0x999));
    expect(unknown.status).toBe(422);
    expect(await unknown.json()).toEqual({ error: "version-unavailable" });
  });

  it("progress: start and stop are reported, stop also ends the encode", async () => {
    const h = harness();
    const cookie = await h.login();
    const report = {
      mediaSourceId: IDS.source,
      playSessionId: "c".repeat(32),
      positionTicks: 1000,
      isPaused: false,
      method: "DirectPlay",
      audioIndex: 1,
      subtitleIndex: -1,
    };
    expect((await h.post(`/api/items/${IDS.film}/progress`, { ...report, event: "start" }, cookie)).status).toBe(200);
    expect((await h.post(`/api/items/${IDS.film}/progress`, { ...report, event: "stop" }, cookie)).status).toBe(200);
    const paths = h.jf.calls.map((c) => `${c.method} ${c.path}`);
    expect(paths).toContain("POST /Sessions/Playing");
    expect(paths).toContain("POST /Sessions/Playing/Stopped");
    const del = h.jf.calls.find((c) => c.path === "/Videos/ActiveEncodings");
    expect(del?.method).toBe("DELETE");
    expect(del?.query.get("playSessionId")).toBe("c".repeat(32));
    expect(del?.query.get("deviceId")).toMatch(/^[A-Za-z0-9_-]{24}$/);
  });

  it("a list says while Jellyfin converts a film for somebody, and not for one that plays as it is", async () => {
    const h = harness();
    const [cookie, other] = [await h.login(), await h.login("ben")];
    const busy = async () => {
      const list = LibraryPageSchema.parse(await (await h.get("/api/library/films", other)).json());
      return list.busy ?? false;
    };
    const report = (event: string, method: string) =>
      h.post(
        `/api/items/${IDS.film}/progress`,
        {
          event,
          method,
          mediaSourceId: IDS.source,
          playSessionId: "d".repeat(32),
          positionTicks: 10_000_000,
          isPaused: false,
          audioIndex: 1,
          subtitleIndex: -1,
        },
        cookie,
      );
    expect(await busy()).toBe(false);
    await report("start", "DirectPlay");
    expect(await busy()).toBe(false);
    await report("stop", "DirectPlay");
    await report("start", "Transcode");
    expect(await busy()).toBe(true);
    await report("stop", "Transcode");
    expect(await busy()).toBe(false);
  });

  it("a playback to keep quiet about is not reported, but its transcode ends", async () => {
    const h = harness();
    const cookie = await h.login();
    const report = {
      mediaSourceId: IDS.source,
      playSessionId: "c".repeat(32),
      positionTicks: 1000,
      isPaused: false,
      method: "DirectPlay",
      audioIndex: 1,
      subtitleIndex: -1,
      silent: true,
    };
    expect((await h.post(`/api/items/${IDS.film}/progress`, { ...report, event: "start" }, cookie)).status).toBe(200);
    expect((await h.post(`/api/items/${IDS.film}/progress`, { ...report, event: "stop" }, cookie)).status).toBe(200);
    const paths = h.jf.calls.map((c) => `${c.method} ${c.path}`);
    expect(paths.filter((p) => p.includes("/Sessions/Playing"))).toEqual([]);
    expect(paths).toContain("DELETE /Videos/ActiveEncodings");
  });

  it("play health finds this device's session by the item it plays (Jellyfin 12.2 sends no PlaySessionId)", async () => {
    const h = harness();
    const cookie = await h.login();
    const res = await h.get(`/api/items/${IDS.film}/play-health?ps=${"c".repeat(32)}&fps=24`, cookie);
    expect(await res.json()).toEqual({
      transcode: { speed: 2, reached: null, videoDirect: false, hardware: true },
    });
    const call = h.jf.calls.filter((c) => c.path === "/Sessions").at(-1);
    expect(call?.query.get("deviceId")).toMatch(/^[A-Za-z0-9_-]{24}$/);
    // Another item on this device, or this item on another device: not ours.
    const other = await h.get(`/api/items/${IDS.streamFilm}/play-health?ps=${"c".repeat(32)}&fps=24`, cookie);
    expect(await other.json()).toEqual({ transcode: null });
    expect((await h.get(`/api/items/${IDS.film}/play-health?ps=x;y`, cookie)).status).toBe(400);
  });

  it("favourites go to Jellyfin", async () => {
    const h = harness();
    const cookie = await h.login();
    expect((await h.post(`/api/items/${IDS.film}/favorite`, { on: true }, cookie)).status).toBe(200);
    expect(h.jf.state.favorite.has(IDS.film)).toBe(true);
    expect((await h.post(`/api/items/${IDS.film}/favorite`, { on: false }, cookie)).status).toBe(200);
    expect(h.jf.state.favorite.has(IDS.film)).toBe(false);
  });

  it("marks a film, an episode, a season and a series as watched and back, for whoever asks and without a playback", async () => {
    const h = harness();
    const cookie = await h.login();
    const marks = () =>
      h.jf.calls.filter((c) => c.path.startsWith("/UserPlayedItems/")).map((c) => `${c.method} ${c.path}`);
    for (const id of [IDS.film, IDS.episode, IDS.season, IDS.series]) {
      const before = marks().length;
      expect((await h.post(`/api/items/${id}/played`, { on: true }, cookie)).status).toBe(200);
      expect((await h.post(`/api/items/${id}/played`, { on: false }, cookie)).status).toBe(200);
      expect(marks().slice(before)).toEqual([`POST /UserPlayedItems/${id}`, `DELETE /UserPlayedItems/${id}`]);
    }
    for (const c of h.jf.calls.filter((x) => x.path.startsWith("/UserPlayedItems/")))
      expect(c.query.get("userId")).toBe(USERS.ada.id);
    // the watch history lists playbacks, and this was none
    expect(h.jf.calls.filter((c) => c.path.startsWith("/Sessions/Playing"))).toEqual([]);
  });

  it("says of each season whether it is watched", async () => {
    const h = harness();
    const cookie = await h.login();
    const seasons = async () =>
      ItemDetailSchema.parse(await (await h.get(`/api/items/${IDS.series}`, cookie)).json()).seasons;
    expect(await seasons()).toEqual([{ id: IDS.season, name: "Season 1", index: 1, played: false }]);
    await h.post(`/api/items/${IDS.season}/played`, { on: true }, cookie);
    expect(await seasons()).toEqual([{ id: IDS.season, name: "Season 1", index: 1, played: true }]);
  });

  it("tells apps that it can, and their player still reads a series from a server that cannot", async () => {
    const h = harness();
    const cookie = await h.login();
    expect(PublicConfigSchema.parse(await (await h.get("/api/config")).json()).watched).toBe(true);
    const now = ItemDetailSchema.parse(await (await h.get(`/api/items/${IDS.series}`, cookie)).json());
    const older = { ...now, seasons: now.seasons.map(({ played, ...x }) => x) };
    vi.stubGlobal("fetch", async () => Response.json(older));
    try {
      expect((await api.item(IDS.series)).seasons).toEqual([{ id: IDS.season, name: "Season 1", index: 1 }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("marks nothing else, nothing hidden, and ends a session Jellyfin no longer knows", async () => {
    const h = harness();
    const cookie = await h.login();
    const boxset = hex(0x901);
    h.jf.state.library.push({ Id: boxset, Name: "Invented Collection", Type: "BoxSet" });
    h.jf.state.hidden.add(`ada:${IDS.streamFilm}`);
    for (const id of [boxset, IDS.streamFilm, hex(0x999), "nonsense"])
      expect((await h.post(`/api/items/${id}/played`, { on: true }, cookie)).status, id).toBe(404);
    expect((await h.post(`/api/items/${IDS.film}/played`, { on: "yes" }, cookie)).status).toBe(400);
    expect(h.jf.state.marked.size).toBe(0);
    h.jf.tokens.clear();
    expect((await h.post(`/api/items/${IDS.film}/played`, { on: true }, cookie)).status).toBe(401);
    expect((await h.get("/api/auth/me", cookie)).status).toBe(401);
  });

  it("keeps the other titles in 'Recently watched' when a whole series was marked", async () => {
    const h = harness();
    const cookie = await h.login();
    const seen = (n: number, day: number, extra: object) => ({
      Id: hex(0x5000 + n),
      Name: `Invented ${n}`,
      Type: "Episode",
      UserData: { Played: true, LastPlayedDate: new Date(Date.UTC(2026, 11, day)).toISOString() },
      ...extra,
    });
    const marked = Array.from({ length: 40 }, (_, n) => seen(n, 20, { SeriesId: hex(0x801), SeriesName: "Long" }));
    h.jf.state.history = [...marked, seen(50, 19, { Type: "Movie" }), seen(51, 18, { Type: "Movie" })];
    const home = HomeSchema.parse(await (await h.get("/api/home", cookie)).json());
    expect(home.recent.map((x) => x.name)).toEqual(["Invented 0", "Invented 50", "Invented 51"]);
  });
});

describe("/jf/ allowlist", () => {
  const id = IDS.film;
  const dashed = `${"1".repeat(8)}-1111-1111-1111-${"1".repeat(12)}`;

  it.each([
    [`/jf/Items/${id}/Images/Primary`, `/Items/${id}/Images/Primary`],
    [`/jf/items/${id}/images/backdrop/0`, `/Items/${id}/Images/Backdrop/0`],
    [`/JF/ITEMS/${id}/IMAGES/LOGO`, `/Items/${id}/Images/Logo`],
    [`/jf/Videos/${id}/stream.mkv`, `/Videos/${id}/stream.mkv`],
    [`/jf/videos/${id}/STREAM.MP4`, `/Videos/${id}/stream.mp4`],
    [`/jf/Videos/${id}/stream`, `/Videos/${id}/stream`],
    [`/jf/videos/${id}/master.m3u8`, `/videos/${id}/master.m3u8`],
    [`/jf/videos/${dashed}/main.m3u8`, `/videos/${dashed}/main.m3u8`],
    [`/jf/videos/${id}/hls1/main/-1.mp4`, `/videos/${id}/hls1/main/-1.mp4`],
    [`/jf/videos/${id}/hls1/main/12.ts`, `/videos/${id}/hls1/main/12.ts`],
    [`/jf/Videos/${id}/${IDS.source}/Subtitles/3/Stream.vtt`, `/Videos/${id}/${IDS.source}/Subtitles/3/Stream.vtt`],
    [`/jf/Videos/${id}/${IDS.source}/Subtitles/3/0/Stream.vtt`, `/Videos/${id}/${IDS.source}/Subtitles/3/0/Stream.vtt`],
  ])("accepts %s", (path, upstream) => {
    expect(matchMedia(path)?.path).toBe(upstream);
  });

  it.each([
    `/jf/Items/${id}/Images/Primary/../../../System/Info`,
    `/jf/Items/${id}/%2e%2e/%2e%2e/System/Info`,
    `/jf/Items/${id}/Images%2FPrimary`,
    `/jf/Items/${id}%2FImages/Primary`,
    `/jf//Items/${id}/Images/Primary`,
    `/jf/Items//${id}/Images/Primary`,
    `/jf/Items/${id}/Images/Primary/`,
    `/jf\\Items\\${id}\\Images\\Primary`,
    `/jf/Items/${id}/Images/Primary;x=1`,
    `/jf/Items/${id}/Images/Primary\0`,
    `/jf/Items/${id.slice(1)}/Images/Primary`,
    `/jf/Items/${id}x/Images/Primary`,
    `/jf/Items/${id}/Images/Chapter/0`,
    `/jf/Items/${id}/Attachments/0`,
    `/jf/Videos/${id}/${IDS.source}/Attachments/0`,
    `/jf/Videos/${id}/stream.html`,
    `/jf/Videos/${id}/stream.svg`,
    `/jf/Videos/${id}/stream.mkv/x`,
    `/jf/videos/${id}/live.m3u8`,
    `/jf/videos/${id}/hls1/main/0.html`,
    `/jf/videos/${id}/hls1/../../System/0.ts`,
    `/jf/Videos/${id}/${IDS.source}/Subtitles/3/Stream.ass`,
    `/jf/Videos/${id}/${IDS.source}/Subtitles/3/Stream.js`,
    "/jf/System/Info",
    "/jf/Users/Me",
    "/jf/Internal/Something",
    "/jf/Sessions/Logout",
    "/jf/",
    "/jfx/Items",
    `/Items/${id}/Images/Primary`,
  ])("refuses %s", (path) => {
    expect(matchMedia(path)).toBeUndefined();
  });

  it("refuses SVG images however the format parameter is spelled", () => {
    const p = `/jf/Items/${id}/Images/Primary`;
    for (const q of ["format=svg", "Format=SVG", "%66ormat=svg", "format=svg%2Bxml", "FORMAT=svg+xml", "format=html"]) {
      expect(matchMedia(p, q), q).toBeUndefined();
    }
    expect(matchMedia(p, "format=webp&maxWidth=300")?.query).toBe("format=webp&maxWidth=300");
  });

  it("cleans the query of a subtitle, too", async () => {
    const path = `/jf/Videos/${id}/${IDS.source}/Subtitles/3/Stream.vtt`;
    const other = `itemId=${IDS.streamFilm}&MediaSourceId=${IDS.streamSource}&%69ndex=4&FORMAT=ass`;
    const match = matchMedia(path, `${other}&copyTimestamps=true`);
    expect(match).toMatchObject({ itemId: id, sourceIds: [IDS.source], query: "copyTimestamps=true" });
    const h = harness();
    expect((await h.get(`${path}?${other}`, await h.login())).status).toBe(200);
    expect(h.jf.calls.at(-1)?.query.toString()).toBe("");
    // a film's version is in its query
    const film = matchMedia(`/jf/Videos/${id}/stream.mkv`, `mediaSourceId=${IDS.source}`);
    expect(film).toMatchObject({ sourceIds: [IDS.source], query: `mediaSourceId=${IDS.source}` });
  });

  it("drops tokens and odd parameters from the query, in any spelling", () => {
    expect(cleanQuery("ApiKey=a&api_key=b&X-Emby-Token=c&apikey=d&%41piKey=e&static=true")).toBe("static=true");
    expect(cleanQuery("Params=a&%70arams=b&liveStreamId=c&LIVESTREAMID=d&static=true")).toBe("static=true");
    expect(cleanQuery(`a%20b=1&ok=2&x=${"y".repeat(600)}`)).toBe("ok=2");
    expect(stripToken("/videos/x/main.m3u8?a=1&ApiKey=secret&b=2")).toBe("/videos/x/main.m3u8?a=1&b=2");
    expect(stripToken("main.m3u8?API_KEY=s")).toBe("main.m3u8");
    expect(stripToken("main.m3u8?bad=%E0%A4%A&ApiKey=s")).toBe("main.m3u8?bad=%E0%A4%A");
    expect(mediaUrl("/videos/x/master.m3u8?ApiKey=s&a=1")).toBe("/jf/videos/x/master.m3u8?a=1");
    expect(
      stripPlaylist(
        '#EXTM3U\n#EXT-X-MAP:URI="hls1/main/-1.mp4?ApiKey=s&x=1"\nhls1/main/0.ts?ApiKey=s\r\n\n#EXT-X-ENDLIST',
      ),
    ).toBe('#EXTM3U\n#EXT-X-MAP:URI="hls1/main/-1.mp4?x=1"\nhls1/main/0.ts\n\n#EXT-X-ENDLIST');
  });
});

describe("/jf/ pass-through", () => {
  const image = `/jf/Items/${IDS.film}/Images/Primary`;

  it("needs a session, and a signed-in request reaches Jellyfin with the token as a header and no cookie", async () => {
    const h = harness();
    const before = h.jf.calls.length;
    expect((await h.get(image)).status).toBe(401);
    expect(h.jf.calls.length).toBe(before);
    const cookie = await h.login();
    const res = await h.request(`${image}?tag=abc&ApiKey=leak`, { headers: { Cookie: `${cookie}; other=1` } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("JPEGDATA");
    const call = h.jf.calls.at(-1);
    expect(call?.path).toBe(`/Items/${IDS.film}/Images/Primary`);
    expect(call?.query.toString()).toBe("tag=abc");
    expect(call?.headers.get("authorization")).toMatch(/^MediaBrowser Client="Loge", .*Token="jftoken/);
    expect(call?.headers.get("cookie")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("private, max-age=604800");
    expect(res.headers.get("etag")).toBe('"img1"');
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });

  it("refuses the attack table on the real request line without calling Jellyfin", async () => {
    const h = harness();
    const cookie = await h.login();
    const before = h.jf.calls.length;
    for (const raw of [
      `/jf/Items/${IDS.film}/Images/Primary/../../../../System/Info`,
      `/jf/Items/${IDS.film}/%2e%2e/%2e%2e/System/Info`,
      `/jf/Items/${IDS.film}%2FImages%2FPrimary`,
      `/jf//Items/${IDS.film}/Images/Primary`,
      `/jf/Items/${IDS.film}/Images/Primary%00`,
      `/jf\\Items\\${IDS.film}\\Images\\Primary`,
      `/jf/Items/${IDS.film}/Attachments/0`,
      `/jf/Videos/${IDS.film}/stream.html`,
      `/jf/Items/${IDS.film}/Images/Primary?format=svg`,
      "/jf/System/Info",
      "/jf/Users/Me",
      "/jf/Internal/x",
    ]) {
      const res = await h.request("/jf/x", { headers: { Cookie: cookie } }, { rawUrl: raw });
      expect(res.status, raw).toBe(404);
      expect(res.headers.get("content-security-policy"), raw).toContain("sandbox");
    }
    // The same through the URL parser (no Node request line), which resolves dot segments first.
    for (const url of [`/jf/Items/${IDS.film}/Images/Primary/../../../../System/Info`, "/jf/System/Info"]) {
      expect((await h.get(url, cookie)).status, url).toBe(404);
    }
    expect(h.jf.calls.length).toBe(before);
  });

  it("only GET and HEAD", async () => {
    const h = harness();
    const cookie = await h.login();
    const before = h.jf.calls.length;
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await h.request(image, {
        method,
        headers: { Cookie: cookie, "Content-Type": "application/json", Origin: "http://player.test" },
      });
      expect(res.status, method).toBe(405);
    }
    expect(h.jf.calls.length).toBe(before);
    const head = await h.request(image, { method: "HEAD", headers: { Cookie: cookie } });
    expect(head.status).toBe(200);
  });

  it("forwards Range and passes 206 with its headers, and nothing else Jellyfin sent", async () => {
    const h = harness();
    const cookie = await h.login();
    const res = await h.request(`/jf/Videos/${IDS.film}/stream.mkv?static=true`, {
      headers: { Cookie: cookie, Range: "bytes=10-19", "If-None-Match": '"x"', "X-Other": "1" },
    });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe("0123456789");
    expect(res.headers.get("content-range")).toBe("bytes 10-19/100");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-type")).toBe("video/x-matroska");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-internal")).toBeNull();
    const call = h.jf.calls.at(-1);
    expect(call?.headers.get("range")).toBe("bytes=10-19");
    expect(call?.headers.get("if-none-match")).toBe('"x"');
    expect(call?.headers.get("x-other")).toBeNull();
  });

  it("asks Jellyfin for uncompressed bytes, and drops a length that no longer fits a decoded body", async () => {
    const h = harness();
    const cookie = await h.login();
    const plain = await h.get(`/jf/Videos/${IDS.film}/stream.mkv?static=true`, cookie);
    expect(h.jf.calls.at(-1)?.headers.get("accept-encoding")).toBe("identity");
    expect(await plain.text()).toHaveLength(100);
    const res = await h.get(`/jf/Videos/${IDS.film}/stream.mkv?enc=1`, cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.text()).toHaveLength(100);
  });

  it("refuses a playlist over 2 MB even when it comes without a length", async () => {
    const h = harness();
    const cookie = await h.login();
    const res = await h.get(`/jf/videos/${IDS.streamFilm}/master.m3u8?big=${3 * 1024 * 1024}`, cookie);
    expect(res.status).toBe(502);
    const ok = await h.get(`/jf/videos/${IDS.streamFilm}/master.m3u8?big=${100 * 1024}`, cookie);
    expect(ok.status).toBe(200);
    expect((await ok.text()).length).toBe(100 * 1024);
  });

  it("replaces a content type that does not fit the path", async () => {
    const h = harness();
    const cookie = await h.login();
    const res = await h.get(`/jf/Videos/${IDS.film}/stream.mkv?odd=1`, cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("strips ApiKey from playlists, and the segments they name pass", async () => {
    const h = harness();
    const cookie = await h.login();
    const master = await h.get(`/jf/videos/${IDS.streamFilm}/master.m3u8?DeviceId=dev`, cookie);
    expect(master.status).toBe(200);
    const text = await master.text();
    expect(text).not.toMatch(/ApiKey|jftoken/);
    expect(text).toContain("main.m3u8?DeviceId=dev");
    expect(master.headers.get("content-length")).toBe(String(Buffer.byteLength(text)));
    const main = await (await h.get(`/jf/videos/${IDS.streamFilm}/main.m3u8`, cookie)).text();
    expect(main).not.toMatch(/ApiKey|jftoken/);
    expect(main).toContain('URI="hls1/main/-1.mp4?x=1"');
    const seg = await h.get(`/jf/videos/${IDS.streamFilm}/hls1/main/0.mp4?runtimeTicks=0`, cookie);
    expect(seg.status).toBe(200);
    expect(seg.headers.get("content-type")).toBe("video/mp4");
    const vtt = await h.get(`/jf/Videos/${IDS.film}/${IDS.source}/Subtitles/3/Stream.vtt`, cookie);
    expect(await vtt.text()).toContain("WEBVTT");
  });

  it("plays nothing Jellyfin does not show this user, although Jellyfin itself would hand it out", async () => {
    const h = harness();
    h.jf.state.hidden.add(`ada:${IDS.film}`);
    const ada = await h.login();
    const ben = await h.login("ben");
    const dashed = IDS.film.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
    const paths = [
      `/jf/Videos/${IDS.film}/stream.mkv?static=true`,
      `/jf/Videos/${dashed}/stream.mkv?static=true`,
      `/jf/videos/${IDS.film}/master.m3u8`,
      `/jf/videos/${IDS.film}/hls1/main/0.mp4`,
      `/jf/Videos/${IDS.film}/${IDS.source}/Subtitles/3/Stream.vtt`,
    ];
    for (const path of paths) {
      const before = h.jf.calls.length;
      expect((await h.get(path, ada)).status, path).toBe(404);
      expect(h.jf.calls.slice(before).every((x) => x.path.startsWith("/Items/"))).toBe(true);
    }
    // what one user may see says nothing about another
    for (const path of paths) expect((await h.get(path, ben)).status, path).toBe(200);
    expect((await h.get(paths[0] as string, ada)).status).toBe(404);
  });

  it("asks Jellyfin once per title, not once per segment, and again after a while", async () => {
    const h = harness();
    const cookie = await h.login();
    const asked = () => h.jf.calls.filter((x) => x.path === `/Items/${IDS.streamFilm}`).length;
    for (let i = 0; i < 5; i++)
      expect((await h.get(`/jf/videos/${IDS.streamFilm}/hls1/main/${i}.mp4`, cookie)).status).toBe(200);
    expect(asked()).toBe(1);
    h.advance(6 * 60_000);
    h.jf.state.hidden.add(`ada:${IDS.streamFilm}`);
    expect((await h.get(`/jf/videos/${IDS.streamFilm}/hls1/main/9.mp4`, cookie)).status).toBe(404);
    expect(asked()).toBe(2);
  });

  it("a 401 from Jellyfin on media ends the session; upstream down is 502", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.setDown(true);
    expect((await h.get(image, cookie)).status).toBe(502);
    h.jf.setDown(false);
    h.jf.tokens.clear();
    const res = await h.get(`/jf/videos/${IDS.streamFilm}/master.m3u8`, cookie);
    expect(res.status).toBe(401);
    expect((await h.get(image, cookie)).status).toBe(401);
  });
});

describe("a stream looked into ahead of Play", () => {
  const warm = (h: ReturnType<typeof harness>, cookie: string, id: string = IDS.streamFilm) =>
    h.post(`/api/items/${id}/warm`, { mediaSourceId: IDS.streamSource }, cookie);

  it("asks Jellyfin once and opens nothing", async () => {
    const h = harness();
    const cookie = await h.login();
    for (let i = 0; i < 3; i++) expect(await (await warm(h, cookie)).json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(h.jf.state.playbackBodies).toHaveLength(1));
    expect(h.jf.state.playbackBodies[0]).toMatchObject({ MediaSourceId: IDS.streamSource, AutoOpenLiveStream: false });
    expect(h.jf.calls.some((c) => c.path.startsWith("/Sessions/Playing"))).toBe(false);
    h.advance(11 * 60_000);
    await warm(h, cookie);
    await vi.waitFor(() => expect(h.jf.state.playbackBodies).toHaveLength(2));
  });

  it("answers when it is done to who asks for that, also to the second one", async () => {
    const h = harness();
    const cookie = await h.login();
    let go = () => {};
    h.jf.state.hang = new Promise((done) => {
      go = () => done(undefined);
    });
    const body = { mediaSourceId: IDS.streamSource, wait: true };
    let answers = 0;
    const asked = [1, 2].map(async () => {
      const res = await h.post(`/api/items/${IDS.streamFilm}/warm`, body, cookie);
      answers += 1;
      return res.status;
    });
    await vi.waitFor(() => expect(h.jf.state.playbackBodies).toHaveLength(1));
    await new Promise((done) => setTimeout(done, 50));
    expect(answers).toBe(0);
    go();
    expect(await Promise.all(asked)).toEqual([200, 200]);
    expect(h.jf.state.playbackBodies).toHaveLength(1);
  });

  it("a failure is no answer to Play, and is tried again", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.setDown(true);
    expect((await warm(h, cookie)).status).toBe(200);
    await vi.waitFor(() => expect(h.log.lines.join("\n")).toContain("warm"));
    h.jf.setDown(false);
    const body = { mediaSourceId: IDS.streamSource, subtitleIndex: -1, profile, maxBitrate: 1e8 };
    expect((await h.post(`/api/items/${IDS.streamFilm}/play`, body, cookie)).status).toBe(200);
    await warm(h, cookie);
    await vi.waitFor(() => expect(h.jf.state.playbackBodies).toHaveLength(2));
  });

  it("Play waits for one that is running, but not for one that hangs", async () => {
    const h = harness();
    const cookie = await h.login();
    h.jf.state.hang = new Promise(() => undefined);
    await warm(h, cookie);
    await vi.waitFor(() => expect(h.jf.state.playbackBodies).toHaveLength(1));
    h.jf.state.hang = null;
    const body = { mediaSourceId: IDS.streamSource, subtitleIndex: -1, profile, maxBitrate: 1e8 };
    const from = Date.now();
    expect((await h.post(`/api/items/${IDS.streamFilm}/play`, body, cookie)).status).toBe(200);
    expect(Date.now() - from).toBeGreaterThan(3_500);
    expect(Date.now() - from).toBeLessThan(6_000);
  }, 10_000);

  it("needs streaming and a session", async () => {
    const h = harness({ features: ["films", "series"] });
    await warm(h, await h.login());
    expect(h.jf.state.playbackBodies).toHaveLength(0);
    expect((await h.post(`/api/items/${IDS.streamFilm}/warm`, { mediaSourceId: IDS.streamSource })).status).toBe(401);
  });
});
