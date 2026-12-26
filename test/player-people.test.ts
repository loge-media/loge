// Someone's page (docs/player.md): who they are, the library's titles with them first, then the others; and that nobody
// is shown a title their account may not see. All names and titles are invented.
import { describe, expect, it } from "vitest";
import { PersonDetailSchema, PersonMoreSchema, PublicConfigSchema } from "../src/player/contracts.ts";
import { asThemselves, dayOf } from "../src/player/people.ts";
import { CATALOG_URL } from "./fakes/catalogue.ts";
import { harness, hex, IDS, USERS } from "./fakes/jellyfin.ts";

type H = ReturnType<typeof harness>;
const VERA = hex(0x701);
const server = { features: ["films", "series", "requests"] as ("films" | "series" | "requests")[] };
const streaming = { features: ["films", "series", "streaming"] as ("films" | "series" | "streaming")[], seerr: null };
const stream = () => harness({ ...streaming, catalog: CATALOG_URL });

const as = (Role: string | null, Type = "Actor") => ({ Id: VERA, Name: "Vera Example", Role, Type });
const title = (n: number, Name: string, ProductionYear: number, over: Record<string, unknown> = {}) => ({
  Id: hex(n),
  Name,
  Type: "Movie",
  LocationType: "FileSystem",
  Path: "/srv/media/films/secret.mkv",
  ProductionYear,
  Genres: ["Drama"],
  ImageTags: { Primary: `tag${n}` },
  ProviderIds: { Tmdb: String(n) },
  People: [as("Captain")],
  ...over,
});
const remote = (n: number, Name: string, over = {}) =>
  title(n, Name, 2010, { LocationType: "Remote", People: [], ...over });

function known(h: H) {
  h.jf.state.persons[VERA] = {
    Name: "Vera Example",
    Overview: "Born by the sea.\n\nPlays captains.",
    // midnight in Berlin, as Jellyfin keeps it
    PremiereDate: "1970-05-01T23:00:00.0000000Z",
    ProductionLocations: ["Example Town"],
    ImageTags: { Primary: "tagvera" },
    ProviderIds: { Tmdb: "77" },
  };
  h.jf.state.library = [
    title(0x801, "Old Harbor", 1999),
    title(0x802, "New Tide", 2020, { People: [as("Mate"), as("", "Director")] }),
    title(0x803, "Late Night Chat", 2024, { People: [as("Self - Guest")] }),
    title(0x804, "Evening Round", 2025, { Type: "Series", Genres: ["Talk"], People: [as("Host")] }),
  ];
}
async function person(h: H, cookie: string, id: string = VERA) {
  const res = await h.get(`/api/people/${id}`, cookie);
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain("/srv/media");
  return PersonDetailSchema.parse(JSON.parse(text));
}
async function more(h: H, cookie: string) {
  const res = await h.get(`/api/people/${VERA}/more`, cookie);
  expect(res.status).toBe(200);
  return PersonMoreSchema.parse(await res.json());
}
const names = (xs: { name: string }[]) => xs.map((x) => x.name);

describe("a person's page", () => {
  it("says who it is, and has the library's titles newest first with appearances last", async () => {
    const h = harness(server);
    known(h);
    const p = await person(h, await h.login());
    expect(p).toMatchObject({
      id: VERA,
      name: "Vera Example",
      image: `/jf/Items/${VERA}/Images/Primary?tag=tagvera`,
      born: "1970-05-02",
      died: null,
      birthplace: "Example Town",
      biography: "Born by the sea.\n\nPlays captains.",
      jobs: ["actor", "director"],
    });
    expect(names(p.library)).toEqual(["New Tide", "Old Harbor", "Evening Round", "Late Night Chat"]);
    expect(p.library[0]).toMatchObject({ id: hex(0x802), jobs: ["actor", "director"], role: "Mate" });
    // the server tells apps that it has this page
    expect(PublicConfigSchema.parse(await (await h.get("/api/config")).json()).people).toBe(true);
  });

  it("has a series they were only a guest in, once, with that role", async () => {
    const h = harness(server);
    known(h);
    const episode = (n: number) => ({
      ...title(n, `Episode ${n}`, 2015, { People: [as("Smuggler", "GuestStar")] }),
      Type: "Episode",
      SeriesId: hex(0x811),
    });
    h.jf.state.library = [
      episode(0x812),
      episode(0x813),
      title(0x811, "Invented Bay", 2015, { Type: "Series", People: [] }),
    ];
    const p = await person(h, await h.login());
    expect(p.library).toHaveLength(1);
    expect(p.library[0]).toMatchObject({ name: "Invented Bay", kind: "Series", role: "Smuggler", jobs: ["actor"] });
  });

  it("is complete without a photo, dates or a biography, and without a single title", async () => {
    const h = harness(server);
    h.jf.state.persons[VERA] = { Name: "Vera Example" };
    const cookie = await h.login();
    expect(await person(h, cookie)).toEqual({
      ...{ id: VERA, name: "Vera Example", image: null, born: null, died: null, birthplace: null, biography: null },
      ...{ jobs: [], library: [] },
    });
    expect(await more(h, cookie)).toEqual({ library: [], titles: [] });
  });

  it("still names them from their titles when Jellyfin says nothing about the person", async () => {
    const h = harness(server);
    known(h);
    const cookie = await h.login();
    h.jf.state.personDown = true;
    expect(await person(h, cookie)).toMatchObject({
      name: "Vera Example",
      biography: null,
      jobs: ["actor", "director"],
    });
    h.jf.state.library = [];
    const res = await h.get(`/api/people/${VERA}`, cookie);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ upstream: "jellyfin" });
  });

  it("needs a session, and is no way to read anything but a person", async () => {
    const h = harness(server);
    known(h);
    for (const path of ["", "/more"]) expect((await h.get(`/api/people/${VERA}${path}`)).status).toBe(401);
    const cookie = await h.login();
    const before = h.jf.calls.length;
    for (const bad of ["x", "..%2FUsers", `${VERA}0`]) {
      for (const path of ["", "/more"]) expect((await h.get(`/api/people/${bad}${path}`, cookie)).status).toBe(404);
    }
    expect(h.jf.calls.length).toBe(before);
    expect((await h.get(`/api/people/${IDS.film}`, cookie)).status).toBe(404);
    expect((await h.get(`/api/people/${hex(0x999)}`, cookie)).status).toBe(404);
  });

  it("has only the kinds the household has", async () => {
    const h = harness({ features: ["films"], seerr: null });
    known(h);
    const p = await person(h, await h.login());
    expect(p.library.every((x) => x.kind === "Movie")).toBe(true);
    expect(p.library).toHaveLength(3);
  });
});

describe("their other titles", () => {
  const credit = (id: number, name: string, over: Record<string, unknown> = {}) => ({
    ...{ id, mediaType: "movie", title: name, releaseDate: "2010-02-03", posterPath: `/credit${id}00000.jpg` },
    ...{ voteCount: 100, character: "Captain" },
    ...over,
  });
  const { character: _, ...crewCredit } = credit(5, "Both Jobs");

  it("with streaming come from Jellyfin's plugin, without what the library has, and play", async () => {
    const h = stream();
    known(h);
    h.jf.state.catalogue = [
      remote(0x901, "Far Shore"),
      // the same film as one in the library
      remote(0x902, "New Tide", { ProviderIds: { Tmdb: String(0x802) } }),
      remote(0x903, "No Poster", { ImageTags: {} }),
      // in the library, where nobody named her
      title(0x904, "Uncredited", 2011, { People: [] }),
    ];
    const cookie = await h.login();
    const m = await more(h, cookie);
    expect(m.titles).toEqual([
      {
        ...{ kind: "Movie", id: null, tmdbId: 0x901, name: "Far Shore", year: 2010, request: false },
        poster: `/jf/Items/${hex(0x901)}/Images/Primary?tag=tag${0x901}`,
        ...{ requested: false, jobs: [], role: null },
      },
    ]);
    expect(names(m.library)).toEqual(["Uncredited"]);
    // opened like a suggestion
    expect(await (await h.get(`/api/suggestions/open/film/${0x901}`, cookie)).json()).toEqual({ id: hex(0x901) });
  });

  it("without streaming come from Seerr, the best known first, each once and without appearances", async () => {
    const h = harness(server);
    known(h);
    h.seerr.credits["77"] = {
      cast: [
        credit(1, "Little Known", { voteCount: 3 }),
        credit(2, "Well Known", { voteCount: 900 }),
        credit(5, "Both Jobs"),
        credit(3, "Night Chat", { character: "Self - Guest" }),
        credit(4, "Evening Talk", { mediaType: "tv", name: "Evening Talk", genreIds: [10767] }),
        credit(6, "Not Yet", { releaseDate: "2099-01-01" }),
        credit(7, "No Poster", { posterPath: null }),
        credit(8, "For Adults", { adult: true }),
        credit(9, "Wished For", { mediaInfo: { status: 2 }, voteCount: 50 }),
        credit(10, "Blocked", { mediaInfo: { status: 6 } }),
        credit(0x801, "Old Harbor"),
      ],
      crew: [
        { ...crewCredit, job: "Director" },
        { ...crewCredit, id: 11, title: "Made The Tea", job: "Runner" },
      ],
    };
    const cookie = await h.login();
    const m = await more(h, cookie);
    expect(names(m.titles)).toEqual(["Well Known", "Both Jobs", "Wished For", "Little Known"]);
    expect(m.titles.map((x) => x.requested)).toEqual([false, false, true, false]);
    expect(m.titles.every((x) => x.request && x.id === null)).toBe(true);
    expect(m.titles[1]).toMatchObject({ jobs: ["actor", "director"], role: "Captain" });
    expect((await h.get(m.titles[0]?.poster ?? "", cookie)).status).toBe(200);
    // the key's own rights: nobody of the household is named
    const asked = h.seerr.calls.filter((c) => c.path.includes("/person/"));
    expect(asked.map((c) => [c.apiUser, c.query.get("language")])).toEqual([[null, "en"]]);
  });

  it("says that Seerr does not answer, and nobody is signed out by its refusal", async () => {
    const h = harness({ ...server, seerr: { url: "http://seerr.test", apiKey: "wrong" } });
    known(h);
    const cookie = await h.login();
    const res = await h.get(`/api/people/${VERA}/more`, cookie);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ upstream: "seerr" });
    expect((await h.get("/api/auth/me", cookie)).status).toBe(200);
  });

  it("are nobody's who may neither play nor ask for them", async () => {
    const locked = { userId: USERS.ada.id, name: "ada", lock: "password" as const, requests: false, keep: false };
    const h = harness({ ...server, profiles: [locked] });
    known(h);
    h.seerr.credits["77"] = { cast: [credit(1, "Wanted")], crew: [] };
    expect(await more(h, await h.login())).toEqual({ library: [], titles: [] });
    expect(names((await more(h, await h.login("ben"))).titles)).toEqual(["Wanted"]);
  });
});

describe("who may see what", () => {
  it("a title that is not shared with someone is missing for them, also where Seerr says the library has it", async () => {
    const h = harness(server);
    known(h);
    h.jf.state.library.push(title(0x805, "Uncredited", 2003, { People: [] }));
    h.seerr.credits["77"] = {
      cast: [0x801, 0x805].map((id) => ({
        ...{ id, mediaType: "movie", title: "Held", releaseDate: "2003-01-01", posterPath: "/held0000000.jpg" },
        ...{ character: "Captain", mediaInfo: { status: 5, jellyfinMediaId: hex(id) } },
      })),
      crew: [],
    };
    for (const id of [0x801, 0x805]) h.jf.state.hidden.add(`ada:${hex(id)}`);
    const ada = await h.login();
    expect(names((await person(h, ada)).library)).not.toContain("Old Harbor");
    // neither shown nor offered to be asked for
    expect(await more(h, ada)).toEqual({ library: [], titles: [] });
    const ben = await h.login("ben");
    expect(names((await person(h, ben)).library)).toContain("Old Harbor");
    expect((await more(h, ben)).library).toMatchObject([{ name: "Uncredited", role: "Captain" }]);
  });

  it("an account with an age limit gets nothing Jellyfin could not judge", async () => {
    for (const policy of [{ MaxParentalRating: 12 }, { BlockedTags: ["x"] }, { BlockUnratedItems: ["Movie"] }]) {
      for (const make of [stream, () => harness(server)]) {
        const h = make();
        known(h);
        h.jf.state.policy = policy;
        h.jf.state.catalogue = [remote(0x901, "Far Shore")];
        const cookie = await h.login();
        expect(await more(h, cookie)).toEqual({ library: [], titles: [] });
        // The page itself asks in a way that the plugin adds nothing to.
        expect(names((await person(h, cookie)).library)).not.toContain("Far Shore");
        expect(h.seerr.calls.some((c) => c.path.includes("/person/"))).toBe(false);
      }
    }
  });
});

it("knows an appearance from a character, and the day from Jellyfin's midnight", () => {
  for (const role of ["Self", "Himself", "Self - Host", "Self (archive footage)", "Vera Example", "Sich selbst"]) {
    expect(asThemselves(role, "Vera Example"), role).toBe(true);
  }
  for (const role of ["Captain", "Selfridge", "Vera", "", null]) expect(asThemselves(role, "Vera Example")).toBe(false);
  // east and west of Greenwich, and none
  expect(["1970-05-01T22:00:00Z", "1970-05-02T00:00:00Z", "1970-05-02T08:00:00Z"].map(dayOf)).toEqual(
    Array(3).fill("1970-05-02"),
  );
  expect([dayOf(null), dayOf("nonsense")]).toEqual([null, null]);
});
