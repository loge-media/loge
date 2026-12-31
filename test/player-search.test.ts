// While somebody searches (docs/player.md, "Search"): titles for what is typed so far, whom they are shown to and what is
// asked for them; and the account's own last searches, which nobody else gets to see.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stillFitting } from "../player/src/features/search/suggestions.ts";
import { nextBox } from "../player/src/lib/next-box.ts";
import { SearchHistorySchema, type Suggestion, TitleSuggestionsSchema } from "../src/player/contracts.ts";
import { MAX_SEARCHES } from "../src/player/search-history.ts";
import { fold, forms, matchRank } from "../src/player/title-match.ts";
import { CATALOG_URL, meta } from "./fakes/catalogue.ts";
import { harness, hex, IDS, ORIGIN, testSettings, USERS } from "./fakes/jellyfin.ts";

type H = ReturnType<typeof harness>;
const DAY = 24 * 3600_000;
const stream = (over = {}) =>
  harness({ features: ["films", "series", "streaming"], seerr: null, catalog: CATALOG_URL, ...over });
const local = () => harness({ features: ["films", "series"], seerr: null });

const title = (n: number, Name: string, over: Record<string, unknown> = {}) => ({
  Id: hex(0x7000 + n),
  Name,
  Type: "Movie",
  LocationType: "FileSystem",
  ProductionYear: 2010,
  ImageTags: { Primary: "taglibrary1" },
  ProviderIds: { Tmdb: String(70_000 + n) },
  ...over,
});

async function suggest(h: H, cookie: string, q: string, from = "library") {
  const res = await h.get(`/api/search/suggest?q=${encodeURIComponent(q)}&from=${from}`, cookie);
  expect(res.status).toBe(200);
  return TitleSuggestionsSchema.parse(await res.json());
}
const names = (x: { items: Suggestion[] }) => x.items.map((i) => i.name);
const listings = (h: H) => h.jf.calls.filter((c) => c.path === "/Items").length;
const searched = (h: H) => h.catalogue.calls.filter((c) => c.includes("/search="));

describe("what fits what is typed", () => {
  const fits = (name: string, typed: string) => matchRank(forms(name), forms(typed));

  it("does not care about case, accents, umlauts and punctuation", () => {
    for (const typed of ["über", "Über", "UBER", "ueber", "UEBER", "u\u0308ber"]) {
      expect(fits("Über den Hügeln", typed), typed).toBe(1);
    }
    expect(fits("Ueber den Huegeln", "über den hü")).toBe(1);
    expect(fits("Amélie's Garden", "amelies gar")).toBe(1);
    expect(fits("Die weiße Straße", "weisse strasse")).toBe(2);
    expect(fits("Smørrebrød", "smorrebrod")).toBe(0);
    expect(fits("Smørrebrød", "smoerrebroed")).toBe(0);
    expect(fits("Low-Tide", "lowtide")).toBe(3);
    expect(fold("  Harbor: Part 2! ")).toBe("harbor part 2");
  });

  it("puts the beginning of a name before a later word, and that before the middle of one", () => {
    expect([
      fits("Light", "light"),
      fits("Lighthouse", "light"),
      fits("City Lights", "light"),
      fits("Moonlight", "light"),
      fits("Harbor", "light"),
    ]).toEqual([0, 1, 2, 5, null]);
    expect(fits("The Lights of Harbor", "harb lig")).toBe(4);
    // two letters are in the middle of nearly everything
    expect(fits("Moonlight", "on")).toBeNull();
    expect(fits("Harbor", "…")).toBeNull();
  });

  it("keeps on the page what still fits while the next answer is on its way", () => {
    const items = ["Über den Hügeln", "Ufer"].map(
      (name): Suggestion => ({ kind: "Movie", id: name, tmdbId: null, name, year: null, poster: null, request: false }),
    );
    expect(stillFitting(items, "ueb").map((x) => x.name)).toEqual(["Über den Hügeln"]);
  });
});

describe("suggestions from the library", () => {
  it("come from memory: one reading for every letter, and the original name counts, too", async () => {
    const h = local();
    h.jf.state.library = [
      title(1, "Über den Hügeln", { OriginalTitle: "Beyond the Hills" }),
      title(2, "Moonlight Harbor"),
      title(3, "Light"),
    ];
    const cookie = await h.login();
    expect(await suggest(h, cookie, "ueb")).toEqual({
      items: [
        {
          kind: "Movie",
          id: hex(0x7001),
          tmdbId: 70_001,
          name: "Über den Hügeln",
          year: 2010,
          poster: `/jf/Items/${hex(0x7001)}/Images/Primary?tag=taglibrary1`,
          request: false,
        },
      ],
      pending: false,
    });
    const asked = listings(h);
    expect(asked).toBe(2); // films and series
    for (const q of ["be", "bey", "beyo", "beyond"])
      expect(names(await suggest(h, cookie, q))).toContain("Über den Hügeln");
    expect(names(await suggest(h, cookie, "light"))).toEqual(["Light", "Moonlight Harbor"]);
    // the same series twice, as the streaming plugin lists it: the one with more episodes
    expect((await suggest(h, cookie, "invented ser")).items.map((x) => x.id)).toEqual([IDS.series]);
    expect(listings(h)).toBe(asked);
    expect((await suggest(h, cookie, "l")).items).toEqual([]);
    expect((await h.get("/api/search/suggest?q=light&from=elsewhere", cookie)).status).toBe(400);
  });

  it("are there at the first letter, once the page has asked for the last searches", async () => {
    const h = local();
    const cookie = await h.login();
    await h.get("/api/search/history", cookie);
    await new Promise((r) => setTimeout(r, 20));
    const asked = listings(h);
    expect(asked).toBe(2);
    expect(names(await suggest(h, cookie, "inv"))).toContain("Invented Film");
    expect(listings(h)).toBe(asked);
  });

  it("show each user only what Jellyfin lets them see, and forget within minutes what it does not any more", async () => {
    const h = local();
    h.jf.state.library = [title(1, "Secret Harbor")];
    h.jf.state.hidden.add(`ben:${hex(0x7001)}`);
    const [ada, ben] = [await h.login("ada"), await h.login("ben")];
    expect(names(await suggest(h, ada, "secret"))).toEqual(["Secret Harbor"]);
    expect(names(await suggest(h, ben, "secret"))).toEqual([]);
    // read as that user, with their own token
    const tokens = new Set(h.jf.calls.filter((c) => c.path === "/Items").map((c) => c.headers.get("authorization")));
    expect(tokens.size).toBe(2);

    h.jf.state.hidden.add(`ada:${hex(0x7001)}`);
    h.advance(6 * 60_000);
    expect(names(await suggest(h, ada, "secret"))).toEqual([]);
    expect((await h.get("/api/search/suggest?q=secret")).status).toBe(401);
  });

  it("find a new title a minute later, and stay for a while when Jellyfin is gone", async () => {
    const h = local();
    const cookie = await h.login();
    expect(names(await suggest(h, cookie, "new harbor"))).toEqual([]);
    h.jf.state.library = [title(1, "New Harbor")];
    h.advance(61_000);
    await suggest(h, cookie, "new harbor"); // brings the list up to date behind the answer
    await new Promise((r) => setTimeout(r, 20));
    expect(names(await suggest(h, cookie, "new harbor"))).toEqual(["New Harbor"]);
    h.jf.setDown(true);
    h.advance(61_000);
    expect(names(await suggest(h, cookie, "new harbor"))).toEqual(["New Harbor"]);
    h.advance(3 * 60_000 + 59_000);
    expect((await h.get("/api/search/suggest?q=new", cookie)).status).toBe(502);
  });

  it("do not ask a Jellyfin that is gone again with every letter, also when nothing was read before", async () => {
    const h = local();
    const cookie = await h.login();
    const type = (q: string) => h.get(`/api/search/suggest?q=${q}&from=library`, cookie);
    h.jf.state.listDown = () => true;
    const before = listings(h);
    const first = await type("in");
    expect(first.status).toBe(502);
    const asked = listings(h);
    expect(asked).toBeGreaterThan(before);
    for (const q of ["inv", "inve", "inven"]) {
      const res = await type(q);
      expect([res.status, await res.json()]).toEqual([502, expect.objectContaining({ error: "upstream-error" })]);
    }
    expect(listings(h)).toBe(asked);
    h.jf.state.listDown = null;
    h.advance(5_000);
    expect(names(await suggest(h, cookie, "inv"))).toContain("Invented Film");
  });

  it("a sign-in Jellyfin refused is nothing the next one has to wait for", async () => {
    const h = local();
    const old = await h.login();
    h.jf.tokens.clear();
    expect((await h.get("/api/search/suggest?q=inv&from=library", old)).status).toBe(401);
    expect(names(await suggest(h, await h.login(), "inv"))).toContain("Invented Film");
  });

  it("have only the kinds that are switched on", async () => {
    const h = harness({ features: ["series"], seerr: null });
    const cookie = await h.login();
    expect(names(await suggest(h, cookie, "invented"))).toEqual(["Invented Series"]);
  });
});

describe("suggestions from the catalogue", () => {
  const setup = async (over = {}) => {
    const h = stream(over);
    h.catalogue.state.hits = [
      meta(9001, "Harbor Lights"),
      meta(9002, "Der Hafen"),
      meta(1234, "Harbor That Is Here"),
      meta(9003, "Harbor of Tomorrow", { releaseInfo: "2099" }),
      meta(9004, "Harbor for Adults", { adult: true }),
    ];
    return { h, cookie: await h.login() };
  };

  it("leave out what the library has, what is not out and what is for adults, and are asked for once", async () => {
    const { h, cookie } = await setup();
    const found = await suggest(h, cookie, "harb", "catalog");
    // the search knows a title by other names, too: such a hit stays, at the end
    expect(found.items.filter((x) => x.kind === "Movie").map((x) => x.name)).toEqual(["Harbor Lights", "Der Hafen"]);
    expect(found.items[0]).toMatchObject({ id: null, tmdbId: 9001, request: false });
    expect(searched(h)).toHaveLength(2);
    await suggest(h, cookie, "harb", "catalog");
    await suggest(h, await h.login("ben"), "harb", "catalog");
    expect(searched(h)).toHaveLength(2);
    // nobody's words are written down
    expect(readFileSync(join(h.dir, "catalogue.json"), "utf8")).not.toMatch(/harb/i);
    expect(h.log.lines.join("\n")).not.toMatch(/harb/i);
  });

  it("begin with two letters from the lists that are here, without a question to anybody outside", async () => {
    const { h, cookie } = await setup();
    await h.get("/api/suggestions", cookie);
    const asked = h.catalogue.calls.length;
    const found = await suggest(h, cookie, "po", "catalog");
    expect(names(found)).toHaveLength(5);
    expect(names(found)[0]).toMatch(/^Popular/);
    expect(h.catalogue.calls).toHaveLength(asked);
  });

  it("leave the start page its share: fast typing is not asked about, but says so", async () => {
    const { h, cookie } = await setup();
    const answers = [];
    for (const q of ["har", "harb", "harbo", "harbor", "harbor l", "harbor li", "harbor lig", "harbor ligh"]) {
      answers.push(await suggest(h, cookie, q, "catalog"));
    }
    expect(searched(h).length).toBeLessThanOrEqual(12);
    expect(answers.at(-1)?.pending).toBe(true);
  });

  it("are for no account with limits, which the catalogue could not judge", async () => {
    const { h, cookie } = await setup();
    h.jf.state.policy = { MaxParentalRating: 12 };
    expect((await suggest(h, cookie, "harb", "catalog")).items).toEqual([]);
    h.jf.state.policy = { BlockedTags: ["x"] };
    expect((await suggest(h, cookie, "harb", "catalog")).items).toEqual([]);
    expect(searched(h)).toEqual([]);
  });

  it("are not there without streaming and requests, nor for a profile that may not ask for titles", async () => {
    const h = local();
    expect((await suggest(h, await h.login(), "harb", "catalog")).items).toEqual([]);
    const profile = { userId: USERS.ada.id, name: "ada", lock: "password" as const, requests: false, keep: false };
    const kid = harness({ features: ["films", "series", "requests"], profiles: [profile] });
    expect((await suggest(kid, await kid.login("ada"), "invented", "catalog")).items).toEqual([]);
    expect(kid.seerr.calls.filter((c) => c.path === "/api/v1/search")).toEqual([]);
  });

  it("can only be asked for where there are requests instead of streams", async () => {
    const h = harness({ features: ["films", "series", "requests"] });
    const cookie = await h.login();
    await h.get("/api/suggestions", cookie);
    const found = await suggest(h, cookie, "wanted", "catalog");
    expect(found.items.length).toBeGreaterThan(0);
    expect(found.items.every((x) => x.request && x.id === null)).toBe(true);
    // a question on nobody's behalf: no member is made a Seerr user by typing
    const calls = h.seerr.calls.filter((c) => c.path === "/api/v1/search");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.apiUser).toBeFalsy();
  });

  it("show the popular titles when the catalogue's search fails", async () => {
    const { h, cookie } = await setup();
    await h.get("/api/suggestions", cookie);
    h.catalogue.state.down = true;
    const found = await suggest(h, cookie, "popular film", "catalog");
    expect(found.items).toHaveLength(5);
    expect(found.pending).toBe(false);
  });
});

describe("a question nobody waits for any more", () => {
  it("ends at Jellyfin, too, and is no failure in the log", async () => {
    const h = stream();
    const cookie = await h.login();
    const gone = new AbortController();
    const first = h.request("/api/search?q=invented", { headers: { Cookie: cookie }, signal: gone.signal });
    gone.abort();
    await Promise.resolve(first).catch(() => null);
    const typed = h.request("/api/search/suggest?q=harbor&from=catalog", {
      headers: { Cookie: cookie },
      signal: AbortSignal.abort(),
    });
    await Promise.resolve(typed).catch(() => null);
    expect(h.log.lines.filter((l) => l.includes("jellyfin.failed"))).toEqual([]);
  });
});

describe("the last searches", () => {
  const list = async (h: H, cookie: string) => {
    const res = await h.get("/api/search/history", cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return SearchHistorySchema.parse(await res.json()).searches;
  };
  const words = async (h: H, cookie: string) => (await list(h, cookie)).map((x) => x.q);
  const used = (h: H, cookie: string, q: unknown) => h.post("/api/search/history", { q }, cookie);
  const forget = (h: H, cookie: string, id = "") =>
    h.request(`/api/search/history${id && `/${id}`}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: cookie },
      body: "{}",
    });

  it("are the account's: nobody else sees them, after a sign-out neither, and they are back with it", async () => {
    const h = local();
    const ada = await h.login("ada");
    await used(h, ada, "Harbor");
    // the same device, another account
    expect((await h.post("/api/auth/logout", {}, ada)).status).toBe(200);
    expect((await h.get("/api/search/history")).status).toBe(401);
    expect((await h.get("/api/search/history", ada)).status).toBe(401);
    const ben = await h.login("ben");
    expect(await words(h, ben)).toEqual([]);
    await used(h, ben, "Lights");
    // ben's requests reach only ben's list, whatever id they name
    const again = await h.login("ada");
    const [entry] = await list(h, again);
    await forget(h, ben, entry?.id);
    await forget(h, ben);
    expect(await words(h, ben)).toEqual([]);
    expect(await words(h, again)).toEqual(["Harbor"]);
  });

  it("have each once, the last one first, and only so many", async () => {
    const h = local();
    const cookie = await h.login();
    for (const q of ["Über den Hügeln", "Harbor", "  uber   den\nhugeln "]) await used(h, cookie, q);
    expect(await words(h, cookie)).toEqual(["uber den hugeln", "Harbor"]);
    for (let n = 1; n <= MAX_SEARCHES; n++) await used(h, cookie, `Film ${n}`);
    const now = await words(h, cookie);
    expect(now).toHaveLength(MAX_SEARCHES);
    expect(now[0]).toBe(`Film ${MAX_SEARCHES}`);
    for (const q of ["", "a", " a ", "x".repeat(201), 5, undefined])
      expect((await used(h, cookie, q)).status).toBe(400);
    expect(await words(h, cookie)).toEqual(now);
  });

  it("go one by one or all at once, and stay gone", async () => {
    const h = local();
    const cookie = await h.login();
    for (const q of ["One Film", "Two Films", "東京"]) await used(h, cookie, q);
    const two = (await list(h, cookie)).find((x) => x.q === "Two Films");
    expect((await forget(h, cookie, two?.id)).status).toBe(200);
    expect(await words(h, cookie)).toEqual(["東京", "One Film"]);
    await h.restart();
    expect(await words(h, cookie)).toEqual(["東京", "One Film"]);
    await forget(h, cookie);
    await h.restart();
    expect(await words(h, cookie)).toEqual([]);
    expect(readFileSync(join(h.dir, "search-history.json"), "utf8")).not.toContain("Film");
  });

  it("are written by the page only, never logged, and forgotten after half a year", async () => {
    const h = local();
    const cookie = await h.login();
    const foreign = { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie } };
    expect((await h.request("/api/search/history", { ...foreign, body: '{"q":"Harbor"}' })).status).toBe(403);
    // looking for something is not using it
    await h.get("/api/search?q=harbor", cookie);
    await suggest(h, cookie, "harbor");
    expect(await words(h, cookie)).toEqual([]);
    await used(h, cookie, "Harbor");
    expect(h.log.lines.join("\n")).not.toContain("Harbor");
    h.advance(181 * DAY);
    const ben = await h.login("ben");
    await used(h, ben, "Lights");
    expect(readFileSync(join(h.dir, "search-history.json"), "utf8")).not.toContain("Harbor");
  });

  it("begin anew after a broken file; one broken entry costs only itself", async () => {
    const h = local();
    const cookie = await h.login();
    const file = join(h.dir, "search-history.json");
    const at = h.now();
    writeFileSync(
      file,
      JSON.stringify({ version: 1, users: { [USERS.ada.id]: [{ q: 5 }, { q: "Harbor", at }], x: [{ q: "Y", at }] } }),
    );
    await h.restart();
    expect(await words(h, cookie)).toEqual(["Harbor"]);
    writeFileSync(file, "{ broken");
    await h.restart();
    expect(await words(h, cookie)).toEqual([]);
    await used(h, cookie, "Lights");
    await h.restart();
    expect(await words(h, cookie)).toEqual(["Lights"]);
  });

  it("stay when the settings change", async () => {
    const h = local();
    const cookie = await h.login();
    await used(h, cookie, "Harbor");
    h.player.settings.save(testSettings({ features: ["films"], seerr: null }));
    expect(await words(h, cookie)).toEqual(["Harbor"]);
  });
});

describe("the arrows between results", () => {
  const box = (left: number, top: number, width = 100, height = 50) => ({
    left,
    top,
    right: left + width,
    bottom: top + height,
  });
  it("go to the neighbour, and nowhere at the edge", () => {
    // two rows of a wide and a small button, then a grid
    const boxes = [box(0, 0, 500), box(504, 0, 40), box(0, 50, 500), box(504, 50, 40), box(0, 200), box(110, 200)];
    const at = (i: number, key: Parameters<typeof nextBox>[2]) => {
      const others = boxes.filter((_, n) => n !== i);
      const to = nextBox(boxes[i] as (typeof boxes)[0], others, key);
      return to < 0 ? -1 : boxes.indexOf(others[to] as (typeof boxes)[0]);
    };
    expect(at(0, "ArrowDown")).toBe(2);
    expect(at(0, "ArrowRight")).toBe(1);
    expect(at(1, "ArrowDown")).toBe(3);
    expect(at(1, "ArrowRight")).toBe(-1);
    expect(at(3, "ArrowUp")).toBe(1);
    expect(at(2, "ArrowDown")).toBe(5);
    expect(at(5, "ArrowLeft")).toBe(4);
    expect(at(0, "ArrowUp")).toBe(-1);
    expect(at(4, "ArrowDown")).toBe(-1);
  });

  it("does not leave out a short row on the way (2026-12-28)", () => {
    const from = box(900, 0);
    // a row that ends far to the left, and right behind it one that has something straight below
    expect(nextBox(from, [box(0, 110), box(110, 110), box(900, 160)], "ArrowDown")).toBe(1);
    expect(nextBox(box(900, 320), [box(0, 110), box(110, 110), box(900, 0)], "ArrowUp")).toBe(1);
  });
});
