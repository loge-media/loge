// What the start page suggests to one user (docs/player.md, "Suggestions"): rows for what they watched last, what is
// popular, and what their library still holds. The history is read from Jellyfin as that user and stays in this
// process; what a watched title leads to is remembered per user, what they have seen is looked up every time.
import type { Context } from "hono";
import { z } from "zod";
import { type AsUser, asUser, CARD_FIELDS, has, kinds } from "./as-user.ts";
import { alike, type Kind, type Title, titleKey } from "./catalogue.ts";
import type { Similar, Suggestion, Suggestions, TitleSuggestions } from "./contracts.ts";
import { homeLists } from "./home.ts";
import { profileOf } from "./household.ts";
import type { Query } from "./http.ts";
import { plainId } from "./jellyfin.ts";
import { type Dto, DtoSchema, dedupeByProvider, isStreamOnly, tmdbIdOf, toCard } from "./jellyfin-map.ts";
import type { AppEnv, Services } from "./services.ts";
import { forms, matchRank } from "./title-match.ts";

const BECAUSE_ROWS = 3;
/** Watched titles looked at for those rows; one that leads to too little is passed over. */
const SEEDS = 5;
const MIN_ROW = 5;
const BECAUSE_ITEMS = 18;
const POPULAR_ITEMS = 24;
const LIBRARY_ITEMS = 18;
/** How long an answer waits for what is not there yet; the rest is fetched with the next question. */
const PATIENCE_MS = 2_500;
const KEEP_MS = 12 * 3600_000;
const KEEP_EMPTY_MS = 2 * 60_000;
const MAX_KEPT = 500;
/** A title that could not be opened is left out this long. */
const MISSING_MS = 24 * 3600_000;
/** The history is read in pages, and to its end: an old series must not come back as a suggestion. */
const HISTORY_PAGE = 1_000;
const HISTORY_PAGES = 50;
/** Films of the same people below this rating are mostly early shorts and guest parts. */
const MIN_PERSON_RATING = 6;
const PER_PERSON = 6;
/** An actor's film, or one Jellyfin finds similar, of quite another kind is none: Jellyfin fills up with anything. */
const MIN_ALIKE = 0.3;
/** Titles with the same person among those of a genre: else one popular series of films fills the row. */
const SAME_PERSON = 2;

interface Candidate extends Suggestion {
  score: number;
  /** who is in it, where only its genre brought it here */
  people?: string[];
}
type Kept = { at: number; found: Candidate[] };

/** What one user may be shown. */
export interface Rights {
  /** titles outside the library, played from the catalogue */
  stream: boolean;
  /** titles outside the library, to be asked for */
  request: boolean;
  /** the account's limits in Jellyfin as text: what was found under others is not shown any more */
  limits: string;
}

const PolicySchema = z.object({
  Policy: z
    .object({
      MaxParentalRating: z.number().nullish(),
      BlockUnratedItems: z.array(z.unknown()).nullish(),
      BlockedTags: z.array(z.unknown()).nullish(),
      AllowedTags: z.array(z.unknown()).nullish(),
      EnableAllFolders: z.boolean().nullish(),
      EnabledFolders: z.array(z.unknown()).nullish(),
    })
    .nullish(),
});

const kindOf = (d: Dto): Kind => (d.Type === "Series" ? "Series" : "Movie");
const lastPlayed = (d: Dto): number => Date.parse(d.UserData?.LastPlayedDate ?? "") || 0;

export const imageOf = (file: string) => `/api/suggestions/image/w342/${file}`;

export class SuggestionEngine {
  readonly #s: Services;
  /** `user:rights:watched title` → what it leads to */
  readonly #kept = new Map<string, Kept>();
  readonly #flights = new Map<string, Promise<Candidate[]>>();
  /** ids Jellyfin gave catalogue titles; good until it restarts, so only the first thing to try */
  readonly #ids = new Map<string, string>();
  /** `user:title` that could not be opened, and when; another user may see it */
  readonly #missing = new Map<string, number>();

  constructor(s: Services) {
    this.#s = s;
    s.settings.onChange(() => {
      this.#kept.clear();
      this.#flights.clear();
      this.#ids.clear();
      this.#missing.clear();
    });
  }

  /**
   * Titles outside the library only for who may play or ask for them. Jellyfin holds an account's age limit and blocked
   * tags only against what it knows, so such an account gets nothing it could not judge.
   */
  async rights(c: Context<AppEnv>, api: AsUser): Promise<Rights> {
    const stream = has(c, "streaming") && this.#s.catalogue.playable();
    const request = !has(c, "streaming") && has(c, "requests") && this.#s.seerr() !== null;
    const p = PolicySchema.parse(await api.get("/Users/Me")).Policy;
    const limited =
      p?.MaxParentalRating != null ||
      [p?.BlockUnratedItems, p?.BlockedTags, p?.AllowedTags].some((x) => (x ?? []).length > 0);
    const asks = profileOf(c.get("settings"), api.userId)?.requests !== false;
    return { stream: stream && !limited, request: request && asks && !limited, limits: JSON.stringify(p ?? null) };
  }

  async for(c: Context<AppEnv>): Promise<Suggestions> {
    const api = asUser(this.#s, c);
    const types = kinds(c, ["Movie", "Series"]);
    const nothing: Suggestions = { because: [], films: [], series: [], library: [], pending: false };
    if (!types) return nothing;
    const { catalogue } = this.#s;
    const [rights, home, watched, library] = await Promise.all([
      this.rights(c, api),
      homeLists(this.#s, c),
      this.#watched(c, api),
      api.list("/Items", {
        IncludeItemTypes: types,
        Recursive: true,
        Filters: "IsUnplayed",
        SortBy: "CommunityRating,SortName",
        SortOrder: "Descending",
        Limit: 100,
        Fields: CARD_FIELDS,
      }),
    ]);

    // Everything the page shows already and everything seen, by both of its names.
    const taken = new Set<string>();
    const take = (x: { id: string | null; kind: Kind; tmdbId: number | null }) => {
      if (x.id) taken.add(x.id);
      if (x.tmdbId) taken.add(titleKey(x.kind, x.tmdbId));
    };
    const free = (x: Suggestion) =>
      !(x.id && taken.has(x.id)) &&
      !(x.tmdbId && (taken.has(titleKey(x.kind, x.tmdbId)) || (!x.id && this.gone(api, x.kind, x.tmdbId))));
    for (const d of [...Object.values(home).flat(), ...watched]) {
      if (d.Type === "Movie" || d.Type === "Series") {
        take({ id: plainId(d.Id), kind: kindOf(d), tmdbId: tmdbIdOf(d) });
      } else if (d.SeriesId) taken.add(plainId(d.SeriesId));
    }

    const patience = new Promise<null>((r) => setTimeout(() => r(null), PATIENCE_MS).unref());
    let pending = false;
    const soon = async <T>(wanted: Promise<T[]>): Promise<T[]> => {
      const got = await Promise.race([wanted.catch(() => []), patience]);
      if (got === null) pending = true;
      return got ?? [];
    };
    const popular = (kind: Kind) =>
      (rights.stream || rights.request) && has(c, kind === "Movie" ? "films" : "series")
        ? soon(catalogue.popular(kind))
        : Promise.resolve([] as Title[]);

    const seeds = watched
      .filter((d) => d.Name && (d.Type === "Series" || d.UserData?.Played || (d.UserData?.PlayedPercentage ?? 0) >= 50))
      .sort((a, b) => lastPlayed(b) - lastPlayed(a))
      .slice(0, SEEDS);
    const [films, series, ...found] = await Promise.all([
      popular("Movie"),
      popular("Series"),
      ...seeds.map((d) => soon(this.#candidates(c, api, d, rights))),
    ]);

    const row = (from: Suggestion[], max: number): Suggestion[] => {
      const out: Suggestion[] = [];
      for (const x of from) {
        if (out.length === max) break;
        if (!free(x)) continue;
        take(x);
        out.push(this.#shown(x));
      }
      return out;
    };
    const because: Suggestions["because"] = [];
    for (const [i, seed] of seeds.entries()) {
      const from = (found[i] ?? []).filter(free);
      if (because.length === BECAUSE_ROWS || from.length < MIN_ROW) continue;
      because.push({ name: seed.Name ?? "", items: row(from, BECAUSE_ITEMS) });
    }
    const asked = !rights.stream;
    return {
      because,
      films: row(
        films.map((t) => fromTitle(t, asked)),
        POPULAR_ITEMS,
      ),
      series: row(
        series.map((t) => fromTitle(t, asked)),
        POPULAR_ITEMS,
      ),
      library: row(dedupeByProvider(library).map(fromItem), LIBRARY_ITEMS),
      pending,
    };
  }

  /** What goes with one title, seen or not: the library's and the catalogue's. */
  async similar(c: Context<AppEnv>, id: string): Promise<Similar> {
    const api = asUser(this.#s, c);
    const read = async (item: string) =>
      DtoSchema.parse(await api.get(`/Items/${item}`, { Fields: "Genres,ProviderIds" }, 20_000));
    let seed = await read(id);
    if (seed.Type === "Episode" && seed.SeriesId) seed = await read(plainId(seed.SeriesId));
    if (seed.Type !== "Movie" && seed.Type !== "Series") return { items: [], pending: false };
    const rights = await this.rights(c, api);
    const patience = new Promise<null>((r) => setTimeout(() => r(null), PATIENCE_MS).unref());
    const found = await Promise.race([this.#candidates(c, api, seed, rights), patience]);
    const [self, tmdb] = [plainId(seed.Id), tmdbIdOf(seed)];
    const items = (found ?? [])
      .filter((x) => x.id !== self && !(tmdb && x.kind === kindOf(seed) && x.tmdbId === tmdb))
      .filter((x) => x.id || (x.tmdbId && !this.gone(api, x.kind, x.tmdbId)))
      .slice(0, BECAUSE_ITEMS)
      .map((x) => this.#shown(x));
    return { items, pending: found === null };
  }

  /**
   * Titles outside the library that fit what somebody is typing: the popular ones, which are here already, and what the
   * catalogue's own search finds. `taken`: `titleKey` of what the library has.
   */
  async matching(
    c: Context<AppEnv>,
    typed: string,
    max: number,
    taken: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<TitleSuggestions> {
    const api = asUser(this.#s, c);
    const { catalogue } = this.#s;
    const wanted = (["Movie", "Series"] as const).filter((k) => has(c, k === "Movie" ? "films" : "series"));
    const rights = await this.rights(c, api);
    if (!rights.stream && !rights.request) return { items: [], pending: false };
    // Without an answer from outside the popular ones are left.
    const found = await catalogue.search(typed, wanted, signal).catch(() => [] as Title[]);
    const q = forms(typed);
    const best = new Map<string, { title: Title; rank: number }>();
    for (const title of [...(found ?? []), ...catalogue.known(wanted)]) {
      const key = titleKey(title.kind, title.tmdb);
      if (best.has(key) || taken.has(key) || this.gone(api, title.kind, title.tmdb)) continue;
      // The search also knows other names of a title: such a hit comes last, but it is one.
      const rank = matchRank(forms(title.name), q) ?? (found?.includes(title) ? 9 : null);
      if (rank !== null) best.set(key, { title, rank });
    }
    const items = [...best.values()].sort((a, b) => a.rank - b.rank).slice(0, max);
    return { items: items.map((x) => fromTitle(x.title, !rights.stream)), pending: found === null };
  }

  /** Not to be offered: just asked for, for adults, or without anything to play. */
  gone(api: AsUser, kind: Kind, tmdb: number): boolean {
    const missing = this.#missing.get(`${api.userId}:${titleKey(kind, tmdb)}`) ?? Number.NEGATIVE_INFINITY;
    return this.#s.catalogue.isHidden(kind, tmdb) || this.#s.now() - missing < MISSING_MS;
  }

  /** The catalogue names a title in the household's language, which Jellyfin's plugin may not. */
  #shown(x: Suggestion): Suggestion {
    const known = x.id === null && x.tmdbId ? this.#s.catalogue.learn(x.kind, x.tmdbId) : undefined;
    return strip(known ? fromTitle(known, x.request) : x);
  }

  /** Every film they saw or began and every series they saw some of, with when that was last. */
  async #watched(c: Context<AppEnv>, api: AsUser): Promise<Dto[]> {
    const common = {
      Recursive: true,
      SortBy: "DatePlayed,SortName",
      SortOrder: "Descending",
      Limit: HISTORY_PAGE,
      EnableTotalRecordCount: false,
    };
    const whole = async (query: Query): Promise<Dto[]> => {
      const out: Dto[] = [];
      for (let n = 0; n < HISTORY_PAGES; n++) {
        const page = await api.list("/Items", { ...common, ...query, StartIndex: n * HISTORY_PAGE });
        out.push(...page);
        if (page.length < HISTORY_PAGE) break;
      }
      return out;
    };
    // Together: an error of one that nobody waits for yet would end the whole process.
    const [films, episodes] = await Promise.all([
      has(c, "films")
        ? Promise.all(
            ["IsPlayed", "IsResumable"].map((Filters) =>
              whole({ IncludeItemTypes: "Movie", Filters, Fields: "Genres,ProviderIds" }),
            ),
          )
        : [],
      has(c, "series") ? whole({ IncludeItemTypes: "Episode", Filters: "IsPlayed" }) : [],
    ]);
    const byId = new Map(films.flat().map((d) => [plainId(d.Id), d]));
    const seen = new Map<string, Dto>();
    for (const e of episodes) if (e.SeriesId && !seen.has(plainId(e.SeriesId))) seen.set(plainId(e.SeriesId), e);
    const ids = [...seen.keys()];
    for (let i = 0; i < ids.length; i += 50) {
      const some = await api.list("/Items", { Ids: ids.slice(i, i + 50).join(","), Fields: "Genres,ProviderIds" });
      for (const d of some) {
        const when = seen.get(plainId(d.Id))?.UserData?.LastPlayedDate ?? null;
        byId.set(plainId(d.Id), { ...d, UserData: { ...d.UserData, LastPlayedDate: when } });
      }
    }
    return [...byId.values()];
  }

  #candidates(c: Context<AppEnv>, api: AsUser, seed: Dto, rights: Rights): Promise<Candidate[]> {
    const key = [api.userId, rights.stream, rights.request, rights.limits, plainId(seed.Id)].join(":");
    const now = this.#s.now();
    const kept = this.#kept.get(key);
    if (kept && now - kept.at < (kept.found.length > 0 ? KEEP_MS : KEEP_EMPTY_MS)) return Promise.resolve(kept.found);
    const running = this.#flights.get(key);
    if (running) return running;
    const settings = c.get("settings");
    const flight = this.#find(c, api, seed, rights)
      .then((found) => {
        if (this.#s.settings.current() === settings) {
          this.#kept.delete(key);
          this.#kept.set(key, { at: now, found });
          if (this.#kept.size > MAX_KEPT) this.#kept.delete(this.#kept.keys().next().value as string);
        }
        return found;
      })
      .finally(() => {
        if (this.#flights.get(key) === flight) this.#flights.delete(key);
      });
    this.#flights.set(key, flight);
    return flight;
  }

  /** What a watched title leads to, the best first. A source that does not answer is left out. */
  async #find(c: Context<AppEnv>, api: AsUser, seed: Dto, rights: Rights): Promise<Candidate[]> {
    const { catalogue } = this.#s;
    const id = plainId(seed.Id);
    const kind = kindOf(seed);
    const tmdb = tmdbIdOf(seed);
    const seerr = has(c, "requests") ? this.#s.seerr() : null;
    const detail = DtoSchema.parse(await api.get(`/Items/${id}`, { Fields: "People,Genres" }));
    const genres = detail.Genres ?? [];
    const people = detail.People ?? [];
    const directors = people.filter((p) => p.Type === "Director").slice(0, 2);
    const actors = people.filter((p) => p.Type === "Actor" && !directors.some((d) => d.Name === p.Name)).slice(0, 2);
    // without genres on both sides there is nothing to judge by
    const fits = (d: Dto) => !d.Genres?.length || genres.length === 0 || alike(d.Genres, genres) >= MIN_ALIKE;

    const lists = await Promise.allSettled([
      // More from the library: Jellyfin compares what it knows itself.
      api.list(`/Items/${id}/Similar`, { Limit: 20, Fields: CARD_FIELDS }).then((ds) =>
        dedupeByProvider(ds.filter((d) => d.Type === kind && fits(d))).map((d, i) => ({
          ...fromItem(d),
          score: 0.9 - i * 0.03,
        })),
      ),
      // What people liked who liked this one.
      tmdb && seerr && (rights.stream || rights.request)
        ? seerr
            .recommendations(kind, tmdb, c.get("settings").language.ui, catalogue.isOut)
            .then((ts) => ts.map((t, i) => ({ ...fromTitle(t, !rights.stream), score: 1.3 - i * 0.03 })))
        : [],
      // The other films of its series.
      rights.stream && kind === "Movie" && tmdb
        ? catalogue.series(tmdb).then((ts) => ts.map((t, i) => ({ ...fromTitle(t, false), score: 2 - i * 0.02 })))
        : [],
      // Other films of its director and leading actors, which Jellyfin's streaming plugin lists for the asking.
      rights.stream && kind === "Movie"
        ? Promise.all(
            [...directors, ...actors].map((p) =>
              api
                .list("/Items", {
                  PersonIds: plainId(p.Id),
                  Recursive: true,
                  IncludeItemTypes: "Movie",
                  Limit: 20,
                  Fields: CARD_FIELDS,
                })
                .catch(() => [] as Dto[]),
            ),
          ).then((all) =>
            all.flatMap((ds, n) =>
              ds
                .filter((d) => (d.CommunityRating ?? 0) >= MIN_PERSON_RATING && d.ImageTags?.Primary && tmdbIdOf(d))
                .map((d) => ({ d, near: alike(d.Genres ?? [], genres) }))
                .filter((x) => n < directors.length || x.near >= MIN_ALIKE)
                .sort((a, b) => b.near - a.near)
                .slice(0, PER_PERSON)
                .map(({ d, near }, i) => ({
                  ...this.remember(d),
                  score: (n < directors.length ? 1.1 : 0.9) + near * 0.2 - i * 0.05,
                })),
            ),
          )
        : [],
      // The popular titles of its genres, the closest first.
      rights.stream
        ? Promise.allSettled(genres.slice(0, 3).map((g) => catalogue.genre(kind, g))).then((all) => {
            const names = new Set(people.map((p) => p.Name));
            return all
              .flatMap((r) => (r.status === "fulfilled" ? r.value : []))
              .map((t) => {
                const known = t.people.filter((p) => names.has(p)).length;
                return {
                  ...fromTitle(t, false),
                  score: alike(t.genres, genres) * 0.7 + Math.min(known, 2) * 0.25 + ((t.rating ?? 5) - 6) * 0.1,
                  people: t.people,
                };
              });
          })
        : [],
    ]);

    const best = new Map<string, Candidate>();
    for (const x of lists.flatMap((r) => (r.status === "fulfilled" ? r.value : []))) {
      const key = x.tmdbId ? titleKey(x.kind, x.tmdbId) : `id:${x.id}`;
      const has = best.get(key);
      // the library's own item wins over the catalogue's entry of the same title
      if (!has) best.set(key, x);
      else best.set(key, { ...(has.id || !x.id ? has : x), score: Math.max(has.score, x.score) });
    }
    return varied([...best.values()].sort((a, b) => b.score - a.score)).slice(0, 80);
  }

  /** A title Jellyfin listed without having it in the library: opened by its TMDB id, its present id is a short cut. */
  remember(d: Dto): Suggestion {
    const item = fromItem(d);
    if (!isStreamOnly(d) || item.tmdbId === null || item.id === null) return item;
    this.#learnId(titleKey(item.kind, item.tmdbId), item.id);
    return { ...item, id: null };
  }

  #learnId(key: string, id: string): void {
    this.#ids.set(key, id);
    if (this.#ids.size > 2_000) this.#ids.delete(this.#ids.keys().next().value as string);
  }

  /** Jellyfin's item for a title of the catalogue; null when it has none to play. */
  async open(c: Context<AppEnv>, kind: Kind, tmdb: number): Promise<string | null> {
    const api = asUser(this.#s, c);
    if (!(await this.rights(c, api)).stream) return null;
    const key = titleKey(kind, tmdb);
    const isIt = (d: Dto) => d.Type === kind && tmdbIdOf(d) === tmdb;
    const known = this.#ids.get(key);
    if (known) {
      // Asked as a list: reading the item itself would put the title into Jellyfin, which only its page does.
      const [d] = await api.list("/Items", { Ids: known, Fields: "ProviderIds" }).catch(() => [] as Dto[]);
      if (d && isIt(d)) return plainId(d.Id);
      this.#ids.delete(key);
    }
    const { catalogue } = this.#s;
    const name = await catalogue.named(kind, tmdb);
    if (!name) return null;
    const query = { IncludeItemTypes: kind, Recursive: true, Limit: 50, Fields: CARD_FIELDS, SearchTerm: name };
    const hits = (await api.list("/Items", query, 20_000)).filter(isIt);
    const hit = hits.find((d) => !isStreamOnly(d)) ?? hits[0];
    if (!hit) {
      this.#missing.set(`${api.userId}:${key}`, this.#s.now());
      if (this.#missing.size > 2_000) this.#missing.delete(this.#missing.keys().next().value as string);
      return null;
    }
    this.#learnId(key, plainId(hit.Id));
    return plainId(hit.Id);
  }
}

/** What only its genre brought here goes to the end once enough others with one of its people are before it. */
function varied(from: Candidate[]): Candidate[] {
  const seen = new Map<string, number>();
  const late: Candidate[] = [];
  const first = from.filter((x) => {
    if (x.people?.some((p) => (seen.get(p) ?? 0) >= SAME_PERSON)) {
      late.push(x);
      return false;
    }
    for (const p of x.people ?? []) seen.set(p, (seen.get(p) ?? 0) + 1);
    return true;
  });
  return [...first, ...late];
}

const strip = ({ kind, id, tmdbId, name, year, poster, request }: Suggestion): Suggestion => ({
  kind,
  id,
  tmdbId,
  name,
  year,
  poster,
  request,
});

export function fromItem(d: Dto): Suggestion {
  const card = toCard(d);
  return {
    kind: kindOf(d),
    id: card.id,
    tmdbId: tmdbIdOf(d),
    name: card.name,
    year: card.year,
    poster: card.poster,
    request: false,
  };
}

const fromTitle = (t: Title, request: boolean): Suggestion => ({
  kind: t.kind,
  id: null,
  tmdbId: t.tmdb,
  name: t.name,
  year: t.year,
  poster: imageOf(t.poster),
  request,
});
