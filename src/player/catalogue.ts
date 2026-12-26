// Popular films and series for the start page's suggestions, from the catalogue the installation has already: AIOStreams'
// TMDB lists (streaming) or Seerr's (requests). What goes out names a list, a genre or a title, never a person. The
// lists are the same for everyone, so they are kept once, in the player's data folder too: the page is filled at once
// after a restart, and without the internet it shows the last ones.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeDurable } from "../fsutil.ts";
import type { PlayerSettings } from "./contracts.ts";
import { type Fetch, UpstreamError } from "./http.ts";
import type { Logger } from "./log.ts";
import { IMAGE_FILE, type SeerrClient } from "./seerr.ts";

export type Kind = "Movie" | "Series";

const TitleSchema = z.object({
  kind: z.enum(["Movie", "Series"]),
  tmdb: z.number().int().positive(),
  name: z.string().min(1),
  year: z.number().int(),
  /** TMDB's file name of the poster */
  poster: z.string().regex(IMAGE_FILE),
  genres: z.array(z.string()),
  /** directors and cast, to recognise what a watched title shares */
  people: z.array(z.string()),
  rating: z.number().nullable(),
});
export type Title = z.infer<typeof TitleSchema>;
export const titleKey = (kind: Kind, tmdb: number): string => `${kind}:${tmdb}`;

/** A list is asked for again after this long; until the new one is there the old one is shown. */
const FRESH_MS = 12 * 3600_000;
/** After a failure the next try waits, so an unreachable catalogue is not asked at every visit: less without any list. */
const RETRY_MS = 2 * 60_000;
const FIRST_RETRY_MS = 10_000;
/** A hidden title is left out this long; by then the lists are new. */
const HIDDEN_MS = 24 * 3600_000;
const TIMEOUT_MS = 12_000;
/** The services start together: one that does not take connections yet is tried again for a while. */
const STARTING_TRIES = 12;
const STARTING_MS = 2_000;
const PAGE = 20;
const MAX_LISTS = 60;
const MAX_NAMES = 5_000;

/**
 * Lists fetched at a time, and the pause between single titles: AIOStreams serves Jellyfin's streaming plugin too, and
 * refuses everyone at one address after 30 lists or 15 titles in five seconds.
 */
const LANES = 4;
const PAUSE_MS = 800;
/** The first visit with a history asks for some forty lists; the rest of the thirty is Jellyfin's. */
const LISTS_AT_ONCE = 20;
const WINDOW_MS = 5_500;
/** Single titles in the same time, of the fifteen: Jellyfin's streaming plugin reads titles there too. */
const TITLES_AT_ONCE = 10;

/** What a search found is good for this long, for everybody who types the same. */
const SEARCH_MS = 10 * 60_000;
const MAX_SEARCHES = 200;
/** Fewer letters fit half of all titles. */
const MIN_SEARCH = 3;
/** Of the lists in that time those for somebody who types: the start page needs the others. */
const TYPED_AT_ONCE = 12;

/** Parts of a film series looked up one by one, when the search for its name did not bring them. */
const MAX_PARTS = 12;
/** What TMDB adds to a film series' name, in the languages of the player. */
const SERIES_WORD = /[\s(–-]*\b(collection|filmreihe|reihe|sammlung|trilogy|trilogie)\)?$/i;

const DAY_MS = 24 * 3600_000;
/**
 * Films this young may not be out at home yet, and Jellyfin's streaming plugin hides those: opening one would lead
 * nowhere. It goes by TMDB's release dates; the catalogue only has the premiere.
 */
const AT_HOME_AFTER_MS = 90 * DAY_MS;
/** Series start on television or a streaming service; a few weeks show whether they are more than this week's news. */
const SETTLED_AFTER_MS = 30 * DAY_MS;

/** Neither shows nor their guests make a suggestion; TMDB writes these the same in most languages. */
const LEFT_OUT = new Set(["Talk", "News", "Reality", "Soap"]);

const Strings = z.union([z.string(), z.array(z.string())]).nullish();
const MetaSchema = z.object({
  id: z.string(),
  name: z.string(),
  poster: z.string().nullish(),
  releaseInfo: z.union([z.string(), z.number()]).nullish(),
  released: z.string().nullish(),
  imdbRating: z.union([z.string(), z.number()]).nullish(),
  genre: Strings,
  genres: Strings,
  director: Strings,
  links: z.array(z.object({ name: z.string(), category: z.string(), url: z.string().nullish() })).nullish(),
  adult: z.boolean().nullish(),
});

const ManifestSchema = z.object({
  catalogs: z.array(
    z.object({
      type: z.string(),
      id: z.string(),
      extra: z.array(z.object({ name: z.string(), options: z.array(z.string()).nullish() })).nullish(),
    }),
  ),
});

const many = (v: z.infer<typeof Strings>): string[] => (Array.isArray(v) ? v : v ? [v] : []);

export function toTitle(kind: Kind, raw: unknown): Title | null {
  const m = MetaSchema.safeParse(raw);
  if (!m.success || m.data.adult === true) return null;
  const d = m.data;
  const genres = many(d.genre ?? d.genres);
  const rating = Number(d.imdbRating ?? Number.NaN);
  const links = (d.links ?? []).filter((l) => l.category === "Cast" || l.category === "Directors").map((l) => l.name);
  const title = TitleSchema.safeParse({
    kind,
    tmdb: Number(/^tmdb:(\d{1,9})$/.exec(d.id)?.[1]),
    name: d.name.trim(),
    year: Number(/^\d{4}/.exec(String(d.releaseInfo ?? d.released ?? ""))?.[0]),
    poster: d.poster?.split("/").at(-1) ?? "",
    genres,
    people: [...new Set([...many(d.director), ...links])].slice(0, 20),
    rating: rating > 0 ? rating : null,
  });
  if (!title.success || genres.length === 0 || genres.some((g) => LEFT_OUT.has(g))) return null;
  return title.data;
}

/** The film series a title belongs to: the add-on links its parts under the series' name. */
export function filmSeries(meta: unknown): { name: string; parts: number[] } | null {
  const m = MetaSchema.safeParse(meta);
  const byName = new Map<string, number[]>();
  for (const l of (m.success && m.data.links) || []) {
    const id = Number(/\/detail\/movie\/tmdb:(\d{1,9})$/.exec(l.url ?? "")?.[1]);
    if (id) byName.set(l.category, [...(byName.get(l.category) ?? []), id]);
  }
  const [found] = [...byName].sort((a, b) => b[1].length - a[1].length);
  return found ? { name: found[0].replace(SERIES_WORD, "").trim(), parts: [...new Set(found[1])] } : null;
}

const words = (name: string): string =>
  name
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");

/** How much two titles' genres have in common, 0 to 1. */
export function alike(a: string[], b: string[]): number {
  const all = new Set([...a, ...b]).size;
  return all === 0 ? 0 : a.filter((g) => b.includes(g)).length / all;
}

/** AIOStreams sends its own errors as an entry with a normal answer around it. */
function refuseError(meta: unknown): void {
  const id = (meta as { id?: unknown } | null)?.id;
  if (typeof id === "string" && id.startsWith("aiostreamserror")) throw new Error("the catalogue refused");
}

/**
 * Without the titles TMDB has no readable name for: they come in the script of their country. In a list that is mostly
 * written in another script, that is the household's own.
 */
export function readable(titles: Title[]): Title[] {
  const latin = titles.filter((t) => /[\p{Script=Latin}\d]/u.test(t.name));
  return latin.length * 2 >= titles.length ? latin : titles;
}

const StoredSchema = z.object({
  version: z.literal(1),
  key: z.string(),
  lists: z.record(z.string(), z.object({ at: z.number(), titles: z.array(TitleSchema) })),
  premieres: z.record(z.string(), z.number().nullable()),
});

interface Source {
  key: string;
  /** AIOStreams' address up to the file names, or null when Seerr has the lists */
  base: string | null;
  language: string;
}

interface Deps {
  dataDir: string;
  settings: () => PlayerSettings | null;
  seerr: () => SeerrClient | null;
  fetch: Fetch;
  now: () => number;
  logger: Logger;
  /** the pause while a service starts; tests shorten it */
  startingMs?: number;
}

type Listed = { at: number; titles: Title[] };

export class Catalogue {
  readonly #d: Deps;
  readonly #file: string;
  #source: Source | null = null;
  #lists = new Map<string, Listed>();
  #premieres = new Map<string, number | null>();
  #names = new Map<string, Title>();
  #hidden = new Map<string, number>();
  #flights = new Map<string, Promise<Title[]>>();
  #failed = new Map<string, number>();
  /** titles whose premiere is still to be asked for, one after another */
  #unchecked = new Map<string, Pick<Title, "kind" | "tmdb">>();
  /** titles looked up for their name, once each */
  #asked = new Set<string>();
  /** what the catalogue's search found, in memory only: these are somebody's words */
  #searches = new Map<string, Listed>();
  #checking = false;
  #busy = 0;
  /** when the last lists were asked for */
  #starts: number[] = [];
  readonly #waiting: (() => void)[] = [];
  /** when the last single titles were asked for */
  #titleStarts: number[] = [];
  #manifest: Promise<z.infer<typeof ManifestSchema>> | null = null;

  constructor(d: Deps) {
    this.#d = d;
    this.#file = join(d.dataDir, "catalogue.json");
  }

  /** Where the lists come from; another source, language, region or release of Loge starts over. */
  #current(): Source | null {
    const s = this.#d.settings();
    const streaming = s?.features.includes("streaming") ? s.catalog : null;
    const seerr = s?.features.includes("requests") ? s.seerr : null;
    if (!s || (!streaming && !seerr)) {
      this.#source = null;
      return null;
    }
    const base = streaming ? streaming.replace(/\/manifest\.json$/, "") : null;
    const key = createHash("sha256")
      .update([base ?? `seerr ${seerr?.url}`, s.language.ui, s.language.country, s.release].join("\n"))
      .digest("hex");
    if (this.#source?.key !== key) {
      this.#source = { key, base, language: s.language.ui };
      this.#lists = new Map();
      this.#premieres = new Map();
      this.#names = new Map();
      this.#hidden = new Map();
      this.#flights = new Map();
      this.#failed = new Map();
      this.#unchecked = new Map();
      this.#asked = new Set();
      this.#searches = new Map();
      this.#manifest = null;
      this.#load(key);
    }
    return this.#source;
  }

  #load(key: string): void {
    try {
      if (!existsSync(this.#file)) return;
      const stored = StoredSchema.parse(JSON.parse(readFileSync(this.#file, "utf8")));
      if (stored.key !== key) return;
      this.#lists = new Map(Object.entries(stored.lists));
      this.#premieres = new Map(Object.entries(stored.premieres));
      for (const l of this.#lists.values()) this.#learn(l.titles);
    } catch {
      // written anew with the next list
    }
  }

  #save(key: string): void {
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      const stored: z.infer<typeof StoredSchema> = {
        version: 1,
        key,
        lists: Object.fromEntries(this.#lists),
        premieres: Object.fromEntries(this.#premieres),
      };
      writeDurable(this.#file, JSON.stringify(stored), 0o600);
    } catch (err) {
      this.#d.logger.warn("catalogue.unsaved", { detail: (err as Error).message });
    }
  }

  #learn(titles: Title[]): void {
    for (const t of titles) {
      const key = titleKey(t.kind, t.tmdb);
      this.#names.delete(key);
      this.#names.set(key, t);
    }
    while (this.#names.size > MAX_NAMES) this.#names.delete(this.#names.keys().next().value as string);
  }

  /** The popular titles of a kind; a rejection means there are none to show, now or from before. */
  popular(kind: Kind): Promise<Title[]> {
    return this.#list(`popular:${kind}`, (source) =>
      source.base === null ? this.#fromSeerr(kind, source) : this.#popular(kind, source),
    ).then((titles) => this.released(titles));
  }

  /** Asks for the popular titles before anyone opens the page. */
  warm(): void {
    const features = this.#d.settings()?.features ?? [];
    if (!this.playable()) return;
    if (features.includes("films")) this.popular("Movie").catch(() => undefined);
    if (features.includes("series")) this.popular("Series").catch(() => undefined);
  }

  /** The popular titles of one genre, as the catalogue names it; empty when it knows no such genre. */
  genre(kind: Kind, genre: string): Promise<Title[]> {
    return this.#list(`genre:${kind}:${genre}`, async (source) => {
      if (source.base === null) return [];
      const top = await this.#find(kind, "top", source);
      if (!top?.options.includes(genre)) return [];
      return this.#pages(kind, source, [
        `${top.id}/genre=${encodeURIComponent(genre)}`,
        `${top.id}/genre=${encodeURIComponent(genre)}&skip=${PAGE}`,
      ]);
    }).then((titles) => this.released(titles));
  }

  /**
   * The other films of a film's series, the oldest first, then what else carries the series' name and is of its kind
   * (spin-offs). Not kept here: which films were asked about says what someone looks at.
   */
  async series(tmdb: number): Promise<Title[]> {
    const source = this.#current();
    if (!source?.base) return [];
    const meta = await this.#meta("Movie", tmdb, source);
    const series = filmSeries(meta);
    if (!series) return [];
    // Neither a failing search nor a part that is not found takes the rest along.
    const search = series.name.length > 2 ? await this.#find("Movie", "search", source).catch(() => null) : null;
    const hits = search
      ? await this.#pages("Movie", source, [`${search.id}/search=${encodeURIComponent(series.name)}`]).catch(() => [])
      : [];
    if (this.#source !== source) return [];
    this.#learn(hits);
    const premieres = new Map<number, number>();
    const read = async (id: number): Promise<Title | null> => {
      const m = await this.#meta("Movie", id, source).catch(() => null);
      premieres.set(id, Date.parse(m?.released ?? ""));
      return m && toTitle("Movie", m);
    };
    const others = series.parts.filter((id) => id !== tmdb).slice(0, MAX_PARTS);
    const own = (await Promise.all(others.map((id) => this.#names.get(titleKey("Movie", id)) ?? read(id)))).filter(
      (t) => t !== null,
    );
    const genres = many(meta.genres ?? meta.genre);
    const named = (t: Title) => ` ${words(t.name)} `.includes(` ${words(series.name)} `);
    const more = hits.filter(
      (t) =>
        t.tmdb !== tmdb &&
        !series.parts.includes(t.tmdb) &&
        named(t) &&
        (genres.length === 0 || alike(t.genres, genres) >= 0.5),
    );
    // Not `released()`: that writes down which days it looked up, and these titles tell what was looked at.
    const year = new Date(this.#d.now()).getUTCFullYear();
    const out = async (t: Title): Promise<boolean> => {
      if (t.year < year - 1 || t.year > year) return t.year < year;
      if (!premieres.has(t.tmdb)) await read(t.tmdb);
      return this.isOut("Movie", premieres.get(t.tmdb) ?? Number.NaN);
    };
    const byYear = (a: Title, b: Title) => a.year - b.year;
    const all = [...own.sort(byYear), ...more.sort(byYear)];
    const there = await Promise.all(all.map(out));
    if (this.#source !== source) return [];
    this.#learn(own);
    return all.filter((_, i) => there[i]);
  }

  /** The titles of the lists that are here already; nothing is asked for. */
  known(kinds: readonly Kind[]): Title[] {
    if (!this.#current()) return [];
    const lists = kinds.flatMap((kind) =>
      [...this.#lists].filter(([id]) => id === `popular:${kind}` || id.startsWith(`genre:${kind}:`)),
    );
    return this.released(lists.flatMap(([, l]) => l.titles));
  }

  /**
   * What the catalogue's own search finds, while somebody types. It never waits for its turn, since by then more letters
   * are typed: null says that there is no room for it right now. Ends with `signal`.
   */
  async search(typed: string, kinds: readonly Kind[], signal: AbortSignal): Promise<Title[] | null> {
    const source = this.#current();
    const q = typed.toLowerCase();
    if (!source || q.length < MIN_SEARCH || kinds.length === 0) return [];
    const key = `${kinds.join()}:${q}`;
    const now = this.#d.now();
    const kept = this.#searches.get(key);
    if (kept && now - kept.at < SEARCH_MS) return kept.titles;
    let found: Title[];
    if (source.base === null) {
      const seerr = this.#d.seerr();
      if (!seerr) return [];
      found = (await seerr.find(q, source.language, signal)).filter((t) => kinds.includes(t.kind));
    } else {
      this.#prune();
      if (this.#busy + kinds.length > LANES || this.#starts.length + kinds.length > TYPED_AT_ONCE) return null;
      const lists = await Promise.all(
        kinds.map(async (kind) => {
          const list = await this.#find(kind, "search", source);
          return list ? this.#pages(kind, source, [`${list.id}/search=${encodeURIComponent(q)}`], signal) : [];
        }),
      );
      // the best film, the best series, the second-best film …
      const longest = Math.max(...lists.map((l) => l.length));
      const mixed = Array.from({ length: longest }, (_, i) => lists.flatMap((l) => l[i] ?? [])).flat();
      // Not `released()`: that writes down which days it looked up. Where the day is not known the title's page says so.
      const year = new Date(now).getUTCFullYear();
      found = mixed.filter((t) => {
        const premiere = this.#premieres.get(titleKey(t.kind, t.tmdb));
        return t.year <= year && (premiere == null || this.isOut(t.kind, premiere));
      });
    }
    if (this.#source !== source) return [];
    this.#learn(found);
    this.#searches.set(key, { at: now, titles: found });
    if (this.#searches.size > MAX_SEARCHES) this.#searches.delete(this.#searches.keys().next().value as string);
    return found;
  }

  /** Whether the lists can be opened in Jellyfin (streaming) or only be asked for. */
  playable(): boolean {
    return this.#current()?.base != null;
  }

  /** A title nobody is to be offered, though the kept lists have it: someone just asked for it, or it is for adults. */
  hide(kind: Kind, tmdb: number): void {
    this.#hidden.set(titleKey(kind, tmdb), this.#d.now());
  }

  /** The request was withdrawn. */
  unhide(kind: Kind, tmdb: number): void {
    this.#hidden.delete(titleKey(kind, tmdb));
  }

  isHidden(kind: Kind, tmdb: number): boolean {
    return this.#d.now() - (this.#hidden.get(titleKey(kind, tmdb)) ?? Number.NEGATIVE_INFINITY) < HIDDEN_MS;
  }

  /** A title as the catalogue describes it; one it was never asked about is looked up meanwhile. */
  learn(kind: Kind, tmdb: number): Title | undefined {
    const key = titleKey(kind, tmdb);
    const known = this.#names.get(key);
    if (!known && this.playable() && !this.#asked.has(key)) {
      this.#asked.add(key);
      this.#unchecked.set(key, { kind, tmdb });
      void this.#check();
    }
    return known;
  }

  /** The name to look a title up by. */
  async named(kind: Kind, tmdb: number): Promise<string | null> {
    const source = this.#current();
    const known = this.#names.get(titleKey(kind, tmdb));
    if (known || !source?.base) return known?.name ?? null;
    try {
      return (await this.#meta(kind, tmdb, source, true)).name;
    } catch (err) {
      const timeout = (err as Error).name === "TimeoutError";
      throw new UpstreamError("tmdb", timeout ? "timeout" : "unreachable");
    }
  }

  async #list(id: string, make: (source: Source) => Promise<Title[]>): Promise<Title[]> {
    const source = this.#current();
    if (!source) return [];
    const have = this.#lists.get(id);
    const now = this.#d.now();
    if (have && now - have.at < FRESH_MS) return have.titles;
    let flight = this.#flights.get(id);
    const wait = have ? RETRY_MS : FIRST_RETRY_MS;
    if (!flight && now - (this.#failed.get(id) ?? Number.NEGATIVE_INFINITY) >= wait) {
      const flights = this.#flights;
      flight = this.#started(() => make(source), source)
        .then((titles) => {
          // the settings may name another catalogue by now
          if (this.#source !== source) return titles;
          this.#lists.delete(id);
          this.#lists.set(id, { at: this.#d.now(), titles });
          while (this.#lists.size > MAX_LISTS) this.#lists.delete(this.#lists.keys().next().value as string);
          this.#learn(titles);
          this.#save(source.key);
          return titles;
        })
        .catch((err) => {
          if (this.#source === source) this.#failed.set(id, this.#d.now());
          this.#d.logger.warn("catalogue.failed", { reason: (err as Error).name, detail: id.split(":")[0] ?? id });
          throw err;
        })
        .finally(() => flights.delete(id));
      flights.set(id, flight);
      // nobody may be waiting for it
      flight.catch(() => undefined);
    }
    if (have) return have.titles;
    if (!flight) throw new Error("the catalogue did not answer");
    return flight;
  }

  async #started<T>(make: () => Promise<T>, source: Source): Promise<T> {
    for (let n = 1; ; n++) {
      try {
        return await make();
      } catch (err) {
        // `fetch` rejects with a TypeError when there is no connection
        const refused = err instanceof TypeError || (err instanceof UpstreamError && err.kind === "unreachable");
        if (!refused || n === STARTING_TRIES || this.#source !== source) throw err;
        await new Promise<void>((r) => setTimeout(r, this.#d.startingMs ?? STARTING_MS).unref());
      }
    }
  }

  async #get(url: string, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const res = await this.#d.fetch(url, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`the catalogue answered ${res.status}`);
    }
    return res.json();
  }

  /** The TMDB add-on's list of that name; what stands in front of it differs between installations. */
  async #find(kind: Kind, name: string, source: Source): Promise<{ id: string; options: string[] } | null> {
    if (!this.#manifest) {
      const asked = this.#get(`${source.base}/manifest.json`).then((r) => ManifestSchema.parse(r));
      this.#manifest = asked;
      asked.catch(() => {
        if (this.#manifest === asked) this.#manifest = null;
      });
    }
    const type = kind === "Movie" ? "movie" : "series";
    const found = (await this.#manifest).catalogs.find((c) => c.type === type && c.id.endsWith(`tmdb.${name}`));
    return found ? { id: found.id, options: found.extra?.find((e) => e.name === "genre")?.options ?? [] } : null;
  }

  async #pages(kind: Kind, source: Source, paths: string[], signal?: AbortSignal): Promise<Title[]> {
    const type = kind === "Movie" ? "movie" : "series";
    const got = await Promise.allSettled(
      paths.map(async (p) => {
        const raw = await this.#inLane(() => this.#get(`${source.base}/catalog/${type}/${p}.json`, signal));
        const { metas } = z.object({ metas: z.array(z.unknown()) }).parse(raw);
        for (const m of metas) refuseError(m);
        return metas;
      }),
    );
    const answered = got.filter((r) => r.status === "fulfilled");
    if (answered.length === 0) throw (got[0] as PromiseRejectedResult | undefined)?.reason ?? new Error("no list");
    const seen = new Map<number, Title>();
    for (const raw of answered.flatMap((r) => r.value)) {
      const t = toTitle(kind, raw);
      if (t && !seen.has(t.tmdb)) seen.set(t.tmdb, t);
    }
    return readable([...seen.values()]);
  }

  async #popular(kind: Kind, source: Source): Promise<Title[]> {
    const [top, trending] = await Promise.all([this.#find(kind, "top", source), this.#find(kind, "trending", source)]);
    return this.#pages(kind, source, [
      ...(trending ? [`${trending.id}/genre=Week`] : []),
      // most of the popular films are not out at home yet
      ...(top ? [top.id, ...(kind === "Movie" ? [1, 2, 3, 4] : [1, 2]).map((n) => `${top.id}/skip=${n * PAGE}`)] : []),
    ]);
  }

  /** `urgent`: someone clicked and waits, so it goes before what is only looked up. */
  async #meta(kind: Kind, tmdb: number, source: Source, urgent = false): Promise<z.infer<typeof MetaSchema>> {
    const type = kind === "Movie" ? "movie" : "series";
    for (;;) {
      const now = Date.now();
      this.#titleStarts = this.#titleStarts.filter((t) => t > now - WINDOW_MS && t <= now);
      if (urgent || this.#titleStarts.length < TITLES_AT_ONCE) break;
      const wait = (this.#titleStarts[0] as number) + WINDOW_MS - now;
      await new Promise<void>((r) => setTimeout(r, wait).unref());
    }
    this.#titleStarts.push(Date.now());
    const raw = await this.#get(`${source.base}/meta/${type}/tmdb:${tmdb}.json`);
    const { meta } = z.object({ meta: z.unknown() }).parse(raw);
    refuseError(meta);
    return MetaSchema.parse(meta);
  }

  #prune(): void {
    const now = Date.now();
    this.#starts = this.#starts.filter((t) => t > now - WINDOW_MS && t <= now);
  }

  async #inLane<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#busy >= LANES) await new Promise<void>((r) => this.#waiting.push(r));
    else this.#busy++;
    try {
      for (;;) {
        this.#prune();
        if (this.#starts.length < LISTS_AT_ONCE) break;
        const wait = (this.#starts[0] as number) + WINDOW_MS - Date.now();
        await new Promise<void>((r) => setTimeout(r, wait).unref());
      }
      this.#starts.push(Date.now());
      return await fn();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#busy--;
    }
  }

  /**
   * Without what is not out yet: by the year where that settles it, else by the day of the premiere. Titles whose day is
   * not known yet are left out and looked up meanwhile, so they are there the next time.
   */
  released(titles: Title[]): Title[] {
    if (this.#current()?.base == null) return titles;
    const now = this.#d.now();
    const year = new Date(now).getUTCFullYear();
    const out = titles.filter((t) => {
      if (t.year < year - (t.kind === "Movie" ? 1 : 0)) return true;
      if (t.year > year) return false;
      const key = titleKey(t.kind, t.tmdb);
      const at = this.#premieres.get(key);
      if (at === undefined) this.#unchecked.set(key, t);
      return at != null && this.isOut(t.kind, at);
    });
    void this.#check();
    return out;
  }

  async #check(): Promise<void> {
    if (this.#checking) return;
    this.#checking = true;
    let source = this.#source;
    let learnt = false;
    try {
      while (source?.base) {
        const next = this.#unchecked.entries().next();
        if (next.done) break;
        const [key, t] = next.value;
        this.#unchecked.delete(key);
        const at = await this.#meta(t.kind, t.tmdb, source).then(
          (m) => {
            if (m.adult === true && this.#source === source) this.hide(t.kind, t.tmdb);
            const title = toTitle(t.kind, m);
            if (title && this.#source === source) this.#learn([title]);
            return Date.parse(m.released ?? "");
          },
          () => undefined, // asked for again the next time it would be shown
        );
        if (this.#source === source && at !== undefined) {
          this.#premieres.set(key, Number.isNaN(at) ? null : at);
          learnt = true;
        }
        source = this.#source;
        await new Promise<void>((r) => setTimeout(r, PAUSE_MS).unref());
      }
    } finally {
      this.#checking = false;
      if (learnt && source) this.#save(source.key);
    }
  }

  /** Whether a title that had its premiere then should be there to watch by now. */
  readonly isOut = (kind: Kind, premiere: number): boolean =>
    premiere + (kind === "Movie" ? AT_HOME_AFTER_MS : SETTLED_AFTER_MS) <= this.#d.now();

  /** Seerr's popular titles that nobody has and nobody asked for. */
  async #fromSeerr(kind: Kind, source: Source): Promise<Title[]> {
    const seerr = this.#d.seerr();
    if (!seerr) return [];
    const pages = await Promise.all([1, 2, 3, 4].map((page) => seerr.popular(kind, page, source.language, this.isOut)));
    return readable(pages.flat());
  }
}
