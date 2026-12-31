// The names of a user's films and series, kept in memory for the suggestions while somebody types: every letter is
// answered from here, not by Jellyfin. Each user has a list of their own, read with their own token, so it holds what
// Jellyfin shows them and nothing else. It is never older than five minutes, as long as a "may see it" counts for
// playing, too (item-access.ts).
import { type AsUser, CARD_FIELDS } from "./as-user.ts";
import { titleKey } from "./catalogue.ts";
import type { Suggestion } from "./contracts.ts";
import { UpstreamError } from "./http.ts";
import { type Dto, dedupeByProvider } from "./jellyfin-map.ts";
import { fromItem } from "./suggestions.ts";
import { forms, matchRank } from "./title-match.ts";

/** Older than this it is read again behind the answer; older than the second it is not used any more. */
const FRESH_MS = 60_000;
const MAX_AGE_MS = 5 * 60_000;
/** After a failure Jellyfin is not asked again with every letter. */
const RETRY_MS = 5_000;
const PAGE = 2_000;
const PAGES = 50;
const MAX_USERS = 30;

interface Entry {
  item: Suggestion;
  names: string[];
}
interface Index {
  at: number;
  entries: Entry[];
  /** `titleKey` of each, so that the catalogue does not offer it again */
  keys: Set<string>;
}

export class LibraryTitles {
  readonly #now: () => number;
  /** `user:kinds` → their titles, the one asked for last at the end */
  readonly #kept = new Map<string, Index>();
  readonly #flights = new Map<string, Promise<Index>>();
  /** the last answer that was none, and when */
  readonly #failed = new Map<string, { at: number; err: unknown }>();

  constructor(now: () => number) {
    this.#now = now;
  }

  clear(): void {
    this.#kept.clear();
    this.#flights.clear();
    this.#failed.clear();
  }

  /** `types`: Jellyfin's names of the kinds that are switched on, "Movie,Series". Rejects when Jellyfin does not answer. */
  async of(api: AsUser, types: string): Promise<Index> {
    const key = `${api.userId}:${types}`;
    const now = this.#now();
    const kept = this.#kept.get(key);
    const age = kept ? now - kept.at : Number.POSITIVE_INFINITY;
    if (kept && age < FRESH_MS) return this.#used(key, kept);
    let flight = this.#flights.get(key);
    const failed = this.#failed.get(key);
    const wait = failed !== undefined && now - failed.at < RETRY_MS;
    if (!flight && !wait) {
      flight = this.#read(api, types)
        .then((index) => {
          if (this.#flights.get(key) === flight) {
            this.#failed.delete(key);
            this.#used(key, index);
          }
          return index;
        })
        .catch((err) => {
          // a refused sign-in is about that one, not about Jellyfin: the user's next sign-in is asked for anew
          if (!(err instanceof UpstreamError && err.status === 401)) this.#failed.set(key, { at: this.#now(), err });
          throw err;
        })
        .finally(() => {
          if (this.#flights.get(key) === flight) this.#flights.delete(key);
        });
      this.#flights.set(key, flight);
      // nobody may be waiting for it
      flight.catch(() => undefined);
    }
    if (kept && age < MAX_AGE_MS) return this.#used(key, kept);
    if (!flight) throw failed?.err;
    return flight;
  }

  #used(key: string, index: Index): Index {
    this.#kept.delete(key);
    this.#kept.set(key, index);
    if (this.#kept.size > MAX_USERS) this.#kept.delete(this.#kept.keys().next().value as string);
    return index;
  }

  async #read(api: AsUser, types: string): Promise<Index> {
    // from before the question: what changes while Jellyfin answers may be missing
    const at = this.#now();
    const all = await Promise.all(types.split(",").map((type) => this.#whole(api, type)));
    const entries = dedupeByProvider(all.flat())
      .filter((d) => d.Name)
      .map((d) => ({
        item: fromItem(d),
        names: [...new Set([...forms(d.Name ?? ""), ...forms(d.OriginalTitle ?? "")])],
      }));
    const keys = new Set(entries.flatMap(({ item: x }) => (x.tmdbId ? [titleKey(x.kind, x.tmdbId)] : [])));
    return { at, entries, keys };
  }

  async #whole(api: AsUser, type: string): Promise<Dto[]> {
    const out: Dto[] = [];
    for (let n = 0; n < PAGES; n++) {
      const page = await api.list(
        "/Items",
        {
          IncludeItemTypes: type,
          Recursive: true,
          SortBy: "SortName",
          SortOrder: "Ascending",
          StartIndex: n * PAGE,
          Limit: PAGE,
          // the number of episodes decides between two copies of a series, and is counted one by one
          Fields: type === "Series" ? `${CARD_FIELDS},OriginalTitle` : "ProviderIds,OriginalTitle",
          EnableImageTypes: "Primary",
          EnableUserData: false,
          EnableTotalRecordCount: false,
        },
        30_000,
      );
      out.push(...page);
      if (page.length < PAGE) break;
    }
    return out;
  }
}

/** The titles that fit best; of those that fit alike the shorter name, which more of has been typed. */
export function bestTitles(index: Index, typed: string, max: number): Suggestion[] {
  const q = forms(typed);
  return index.entries
    .flatMap(({ item, names }) => {
      const rank = matchRank(names, q);
      return rank === null ? [] : [{ item, rank }];
    })
    .sort((a, b) => a.rank - b.rank || a.item.name.length - b.item.name.length)
    .slice(0, max)
    .map((x) => x.item);
}
