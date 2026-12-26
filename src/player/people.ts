// Someone from a title's cast and crew (docs/player.md, "A person's page"): who they are and what the library has with
// them, both from Jellyfin as the signed-in user, and their other titles from where the suggestions have theirs.
import type { Context } from "hono";
import { z } from "zod";
import { type AsUser, asUser, CARD_FIELDS, has, kinds } from "./as-user.ts";
import { type Kind, titleKey } from "./catalogue.ts";
import type { PersonCard, PersonDetail, PersonJob, PersonMore, PersonTitle } from "./contracts.ts";
import { UpstreamError } from "./http.ts";
import { plainId } from "./jellyfin.ts";
import { type Dto, DtoSchema, dedupeByProvider, imageUrl, isStreamOnly, tmdbIdOf, toCard } from "./jellyfin-map.ts";
import { availability, IMAGE_FILE, type SeerrCredit } from "./seerr.ts";
import type { AppEnv, Services } from "./services.ts";
import { imageOf, type SuggestionEngine } from "./suggestions.ts";

/** Jellyfin looks someone up on the internet when it knows little of them (3 s at most), and so does its plugin. */
const PERSON_MS = 8_000;
const MORE_MS = 14_000;
const MAX_LIBRARY = 200;
const MAX_EPISODES = 500;
const MAX_MORE = 60;
/** Titles Seerr says the library has, though they do not name the person there: the best known. */
const MAX_OWNED = 24;
/** Ids in one question to Jellyfin, which go into its address. */
const IDS_AT_ONCE = 50;

const JOBS: Record<string, PersonJob> = {
  Actor: "actor",
  GuestStar: "actor",
  Director: "director",
  Writer: "writer",
};
/** The same from TMDB, by the names it has for writing. */
const CREW: Record<string, PersonJob> = {
  Director: "director",
  Writer: "writer",
  Screenplay: "writer",
  Story: "writer",
  Teleplay: "writer",
  Novel: "writer",
  Author: "writer",
  Creator: "writer",
};
/** Talk shows, news and reality, as the library names them and by TMDB's number. */
const SHOWS = new Set(["talk", "talk show", "news", "reality", "reality-tv"]);
const SHOW_GENRES = new Set([10767, 10763, 10764]);

type Credit = Pick<PersonCard, "jobs" | "role">;
const unique = <T>(xs: T[]): T[] => [...new Set(xs)];

/** Whether a role is the person as themselves ("Self - Guest", their own name, "(archive footage)"), not a character. */
export function asThemselves(role: string | null | undefined, name: string): boolean {
  const r = (role ?? "").trim().toLowerCase();
  if (!r) return false;
  const own = name.trim().toLowerCase();
  if (r.includes("archive footage") || (own && (r === own || r.startsWith(`${own} (`)))) return true;
  return /^(self|himself|herself|themsel(f|ves)|(sich )?selbst)(?!\p{L})/u.test(r);
}

/** Jellyfin keeps midnight at the server's place as UTC, so the nearest day is the one that was meant. */
export function dayOf(date: string | null | undefined): string | null {
  const at = Date.parse(date ?? "");
  return Number.isNaN(at) ? null : new Date(at + 12 * 3600_000).toISOString().slice(0, 10);
}

const entriesOf = (d: Dto, id: string) => (d.People ?? []).filter((p) => plainId(p.Id) === id);

function creditOf(d: Dto, id: string): Credit {
  const all = entriesOf(d, id);
  return {
    jobs: unique(all.flatMap((p) => JOBS[p.Type ?? ""] ?? [])),
    role: all.find((p) => JOBS[p.Type ?? ""] === "actor" && p.Role)?.Role ?? null,
  };
}

interface Held {
  title: Dto;
  /** what names the person: the title itself, or an episode of it */
  names: Dto;
}

/** The titles of the library that name this person, as this user may see them. */
async function heldWith(c: Context<AppEnv>, api: AsUser, id: string): Promise<Held[]> {
  const types = kinds(c, ["Movie", "Series"]);
  if (!types) return [];
  // The last one leaves the answer to Jellyfin: its streaming plugin adds the person's other titles to a plain question.
  const theirs = { PersonIds: id, Recursive: true, EnableTotalRecordCount: false, ExcludeLocationTypes: "Virtual" };
  const [titles, episodes] = await Promise.all([
    api.list("/Items", {
      ...theirs,
      IncludeItemTypes: types,
      SortBy: "PremiereDate,SortName",
      SortOrder: "Descending",
      Limit: MAX_LIBRARY,
      Fields: `${CARD_FIELDS},People`,
    }),
    has(c, "series")
      ? api.list("/Items", {
          ...theirs,
          IncludeItemTypes: "Episode",
          Limit: MAX_EPISODES,
          EnableImages: false,
          EnableUserData: false,
        })
      : [],
  ]);
  // A guest, or who directed one episode, is named there and not by the series.
  const known = new Set(titles.map((d) => plainId(d.Id)));
  const bySeries = new Map<string, string>();
  for (const e of episodes) {
    const series = e.SeriesId ? plainId(e.SeriesId) : null;
    if (series && !known.has(series) && !bySeries.has(series)) bySeries.set(series, plainId(e.Id));
  }
  const [series, named] = await Promise.all([
    byIds(api, [...bySeries.keys()], CARD_FIELDS),
    byIds(api, [...bySeries.values()], "People"),
  ]);
  return [
    ...titles.map((title) => ({ title, names: title })),
    ...series.map((title) => {
      const episode = bySeries.get(plainId(title.Id));
      return { title, names: named.find((e) => plainId(e.Id) === episode) ?? title };
    }),
  ];
}

async function byIds(api: AsUser, ids: string[], Fields: string): Promise<Dto[]> {
  const parts: Promise<Dto[]>[] = [];
  for (let i = 0; i < ids.length; i += IDS_AT_ONCE) {
    parts.push(api.list("/Items", { Ids: ids.slice(i, i + IDS_AT_ONCE).join(","), Fields }));
  }
  return (await Promise.all(parts)).flat();
}

async function readPerson(api: AsUser, id: string): Promise<Dto | null> {
  const d = DtoSchema.parse(await api.get(`/Items/${id}`, {}, PERSON_MS));
  return d.Type === "Person" ? d : null;
}

/** A title of the library, or null when this user may not see it. */
async function readVisible(api: AsUser, id: string): Promise<Dto | null> {
  try {
    return DtoSchema.parse(await api.get(`/Items/${id}`));
  } catch (err) {
    if (err instanceof UpstreamError && err.status === 404) return null;
    throw err;
  }
}

/** Null when there is no such person for this user. */
export async function personDetail(s: Services, c: Context<AppEnv>, id: string): Promise<PersonDetail | null> {
  const api = asUser(s, c);
  let failed: unknown = null;
  const [person, held] = await Promise.all([
    readPerson(api, id).catch((err: unknown) => {
      failed = err;
      return null;
    }),
    heldWith(c, api, id),
  ]);
  // Without an answer about the person their titles still say who it is.
  const named = held.flatMap((h) => entriesOf(h.names, id))[0];
  if (!person && !named) {
    if (failed) throw failed;
    return null;
  }
  if (failed instanceof UpstreamError && failed.status === 401) throw failed;
  if (failed) s.logger.warn("jellyfin.failed", { upstream: "jellyfin", detail: "person" });

  const name = person?.Name ?? named?.Name ?? "";
  const names = new Map(held.map((h) => [h.title, h.names]));
  const cards = dedupeByProvider(held.map((h) => h.title)).map((d): PersonCard => {
    return { ...toCard(d), ...creditOf(names.get(d) ?? d, id) };
  });
  const appears = (x: PersonCard) =>
    x.genres.some((g) => SHOWS.has(g.toLowerCase())) || (asThemselves(x.role, name) && x.jobs.length < 2);
  cards.sort((a, b) => Number(appears(a)) - Number(appears(b)) || (b.year ?? 0) - (a.year ?? 0));

  const count = (job: PersonJob) => cards.filter((x) => x.jobs.includes(job)).length;
  return {
    id,
    name,
    image: person
      ? imageUrl(person.Id, "Primary", person.ImageTags?.Primary)
      : imageUrl(id, "Primary", named?.PrimaryImageTag),
    born: dayOf(person?.PremiereDate),
    died: dayOf(person?.EndDate),
    birthplace: person?.ProductionLocations?.[0]?.trim() || null,
    biography: person?.Overview?.trim() || null,
    jobs: unique(cards.flatMap((x) => x.jobs)).sort((a, b) => count(b) - count(a)),
    library: cards,
  };
}

/** What else there is with this person, for who may play or ask for titles outside the library. */
export async function personMore(
  s: Services,
  c: Context<AppEnv>,
  engine: SuggestionEngine,
  id: string,
): Promise<PersonMore> {
  const api = asUser(s, c);
  const types = kinds(c, ["Movie", "Series"]);
  const rights = await engine.rights(c, api);
  if (!types || (!rights.stream && !rights.request)) return { library: [], titles: [] };
  const held = await heldWith(c, api, id);
  const known = new Set<string>();
  for (const { title: d } of held) {
    known.add(plainId(d.Id));
    const tmdb = tmdbIdOf(d);
    if (tmdb) known.add(titleKey(d.Type === "Series" ? "Series" : "Movie", tmdb));
  }

  if (rights.stream) {
    // Exactly the question of a person's page in Jellyfin's own apps, which its streaming plugin answers with the library
    // first and the rest by popularity, without appearances and what is not out yet.
    const query = { PersonIds: id, Recursive: true, IncludeItemTypes: types, Fields: CARD_FIELDS };
    const all = await api.list("/Items", { ...query, Limit: held.length + MAX_MORE }, MORE_MS);
    const out: PersonMore = { library: [], titles: [] };
    for (const d of dedupeByProvider(all)) {
      const x = engine.remember(d);
      const key = x.tmdbId ? titleKey(x.kind, x.tmdbId) : null;
      if (known.has(plainId(d.Id)) || (key && known.has(key))) continue;
      if (!isStreamOnly(d)) out.library.push({ ...toCard(d), jobs: [], role: null });
      else if (x.poster && x.tmdbId && !engine.gone(api, x.kind, x.tmdbId)) {
        out.titles.push({ ...x, jobs: [], role: null, requested: false });
      }
    }
    return out;
  }

  const person = await readPerson(api, id);
  const tmdb = person ? tmdbIdOf(person) : null;
  const seerr = s.seerr();
  if (!person || !tmdb || !seerr) return { library: [], titles: [] };
  const credits = await seerr.credits(tmdb, c.get("settings").language.ui).catch((err: unknown) => {
    throw err instanceof z.ZodError ? new UpstreamError("seerr", "invalid") : err;
  });
  const wanted = filmography(credits, person.Name ?? "", s.now()).filter(
    (x) => types.split(",").includes(x.kind) && !known.has(titleKey(x.kind, x.tmdbId)),
  );
  // What Seerr calls available is shown as the library's own, to those who may see it there, and to nobody else. Asked
  // one by one: a list of ids leaves out what is above an age limit, but not libraries that are not shared with them.
  const owned = wanted.filter((x) => x.libraryId && !known.has(x.libraryId)).slice(0, MAX_OWNED);
  const visible = await Promise.all(owned.map((x) => readVisible(api, x.libraryId ?? "")));
  return {
    library: owned.flatMap(({ kind, jobs, role }, i) => {
      const d = visible[i];
      return d?.Type === kind ? [{ ...toCard(d), jobs, role }] : [];
    }),
    titles: wanted
      .filter((x) => x.state !== "held")
      .slice(0, MAX_MORE)
      .map(({ kind, tmdbId, name, year, poster, jobs, role, state }) => ({
        ...{ kind, id: null, tmdbId, name, year, poster, request: true, jobs, role },
        requested: state === "requested",
      })),
  };
}

interface Listed extends Omit<PersonTitle, "tmdbId" | "id" | "request" | "requested"> {
  kind: Kind;
  tmdbId: number;
  state: "free" | "requested" | "held";
  libraryId: string | null;
  votes: number;
}

/** Someone's titles among their credits, each once, the best known first: no appearances and nothing still to come. */
export function filmography(credits: SeerrCredit[], person: string, now: number): Listed[] {
  const found = new Map<string, Listed>();
  for (const x of credits) {
    const kind = x.mediaType === "movie" ? "Movie" : x.mediaType === "tv" ? "Series" : null;
    const job = x.job ? CREW[x.job] : asThemselves(x.character, person) ? undefined : "actor";
    if (!kind || !job || (x.genreIds ?? []).some((g) => SHOW_GENRES.has(g))) continue;
    const key = titleKey(kind, x.id);
    const role = job === "actor" ? x.character?.trim() || null : null;
    const before = found.get(key);
    if (before) {
      before.jobs = unique([...before.jobs, job]);
      before.role ??= role;
      continue;
    }
    const premiere = (kind === "Movie" ? x.releaseDate : x.firstAirDate) ?? "";
    const poster = (x.posterPath ?? "").replace(/^\//, "");
    const name = x.title ?? x.name;
    const state = stateOf(x.mediaInfo?.status);
    if (!name || !state) continue;
    // the library's own entry has all of that
    if (state !== "held" && (!IMAGE_FILE.test(poster) || !(Date.parse(premiere) <= now))) continue;
    const libraryId = plainId(x.mediaInfo?.jellyfinMediaId ?? "");
    found.set(key, {
      kind,
      tmdbId: x.id,
      name,
      year: Number(premiere.slice(0, 4)) || null,
      poster: imageOf(poster),
      jobs: [job],
      role,
      state,
      libraryId: state === "held" && /^[0-9a-f]{32}$/.test(libraryId) ? libraryId : null,
      votes: x.voteCount ?? 0,
    });
  }
  return [...found.values()].sort((a, b) => b.votes - a.votes);
}

/** Null for what nobody is to ask for: Seerr has 6 for titles its owner blocked, and 7 for deleted ones. */
function stateOf(status: number | null | undefined): Listed["state"] | null {
  if (status == null || status === 1 || status === 7) return "free";
  const have = availability(status);
  if (have === "unknown") return null;
  return have === "available" || have === "partial" ? "held" : "requested";
}
