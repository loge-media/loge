// The household's watch history (docs/player.md §2.7i). Two sources tell the same playbacks: the player's own reports,
// at once and to the second, and Jellyfin's activity log, which the controller brings every few minutes
// (src/wire/history.ts) and which also knows Jellyfin's other apps. So everything here can come twice, in any order.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeDurable } from "../fsutil.ts";
import { type HistoryPlay, HistoryPlaySchema, type HistoryPush, type HistoryTitle } from "./contracts.ts";
import type { AccountStore } from "./gone-accounts.ts";
import { plainId } from "./jellyfin.ts";
import type { Dto } from "./jellyfin-map.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const KEEP_MS = 365 * DAY;
/** For the whole household; the oldest go first. */
export const MAX_VIEWS = 20_000;
/** Shorter than this was a wrong tap. */
export const SHORTEST_MS = 2 * MINUTE;
/** A title that goes on within this time is the same evening: another quality, a pause, another device. */
export const PAUSE_MS = 3 * 60 * MINUTE;
/** Jellyfin takes a title as watched from here on, too. */
const END = 0.9;
const TICKS_PER_MS = 10_000;
const MAX_SESSIONS = 200;

const ViewSchema = HistoryPlaySchema.extend({ id: z.string(), added: z.number() });
type View = z.infer<typeof ViewSchema>;
const StoredSchema = z.object({
  version: z.literal(1),
  until: z.number().nullable(),
  users: z.record(z.string(), z.string()),
  cleared: z.record(z.string(), z.number()),
  views: z.array(z.unknown()),
});

interface State {
  until: number | null;
  /** user id → name */
  users: Map<string, string>;
  /** user id → when they deleted their history; what began before that does not come back */
  cleared: Map<string, number>;
  views: View[];
}

export interface Watcher {
  id: string;
  name: string;
}
type Played = Omit<HistoryPlay, "userId" | "title">;

/** Null for what the history does not keep: trailers, music, live TV. */
export function titleOf(d: Dto): HistoryTitle | null {
  if (d.Type !== "Movie" && d.Type !== "Episode") return null;
  const episode = d.Type === "Episode";
  return {
    kind: d.Type,
    name: (d.Name ?? "").slice(0, 300),
    year: d.ProductionYear ?? null,
    seriesName: episode ? (d.SeriesName?.slice(0, 300) ?? null) : null,
    season: episode ? (d.ParentIndexNumber ?? null) : null,
    episode: episode ? (d.IndexNumber ?? null) : null,
  };
}

/** The same film, also when a file has taken the place of its stream and has another id. */
const sameTitle = (a: HistoryPlay, b: HistoryPlay): boolean =>
  a.itemId === b.itemId ||
  (a.title.kind === b.title.kind &&
    a.title.name === b.title.name &&
    a.title.year === b.title.year &&
    a.title.seriesName === b.title.seriesName &&
    a.title.season === b.title.season &&
    a.title.episode === b.title.episode);

/** Newest first, what has no date last. */
const newestFirst = (a: View, b: View): number =>
  (b.start ?? 0) - (a.start ?? 0) || Number(a.id > b.id) - Number(a.id < b.id);

export class WatchHistory implements AccountStore {
  readonly #file: string;
  readonly #now: () => number;
  readonly #failed: (reason: string) => void;
  #state: State | null = null;
  /** play session → the length of its file, and since when it plays */
  readonly #sessions = new Map<string, { runtime: number | null; start: number | null }>();

  constructor(dataDir: string, now: () => number, failed: (reason: string) => void) {
    this.#file = join(dataDir, "history.json");
    this.#now = now;
    this.#failed = failed;
  }

  #all(): State {
    if (this.#state) return this.#state;
    const state: State = { until: null, users: new Map(), cleared: new Map(), views: [] };
    this.#state = state;
    try {
      if (existsSync(this.#file)) {
        const s = StoredSchema.parse(JSON.parse(readFileSync(this.#file, "utf8")));
        state.until = s.until;
        state.users = new Map(Object.entries(s.users));
        state.cleared = new Map(Object.entries(s.cleared));
        for (const value of s.views) {
          const view = ViewSchema.safeParse(value); // a broken one costs only itself
          if (view.success) state.views.push(view.data);
        }
      }
    } catch (err) {
      this.#failed((err as Error).message);
    }
    return state;
  }

  #write(): void {
    const s = this.#all();
    const old = this.#now() - KEEP_MS;
    s.views = s.views.filter((v) => (v.end ?? v.added) > old);
    if (s.views.length > MAX_VIEWS) s.views = s.views.sort(newestFirst).slice(0, MAX_VIEWS);
    mkdirSync(dirname(this.#file), { recursive: true });
    const { until, users, cleared, views } = s;
    const file = {
      version: 1,
      until,
      users: Object.fromEntries(users),
      cleared: Object.fromEntries(cleared),
      views,
    };
    writeDurable(this.#file, JSON.stringify(file), 0o600);
  }

  #save(): void {
    try {
      this.#write();
    } catch (err) {
      this.#failed((err as Error).message);
    }
  }

  /** Up to when Jellyfin's log is in here; null before the first time. */
  get until(): number | null {
    return this.#all().until;
  }

  // ---------------------------------------------------------------- the player's own reports

  #session(id: string, value: { runtime: number | null; start: number | null }): void {
    this.#sessions.delete(id);
    this.#sessions.set(id, value);
    if (this.#sessions.size > MAX_SESSIONS) this.#sessions.delete(this.#sessions.keys().next().value as string);
  }

  /** A version was opened; `runtime` in ticks. */
  opened(playSessionId: string, runtime: number | null): void {
    this.#session(playSessionId, { runtime, start: null });
  }

  /**
   * A report Jellyfin has taken. Answers with the playback once it is over. One whose start this process has not seen is
   * left to Jellyfin's log.
   */
  reported(
    who: Watcher,
    itemId: string,
    p: { event: "start" | "progress" | "stop"; playSessionId: string; positionTicks: number },
  ): Played | null {
    const key = p.playSessionId;
    const s = this.#sessions.get(key);
    if (p.event === "start") {
      this.#session(key, { runtime: s?.runtime ?? null, start: s?.start ?? this.#now() });
      return null;
    }
    if (p.event === "progress") return null;
    this.#sessions.delete(key);
    if (!s || s.start === null) return null;
    this.#all().users.set(who.id, who.name);
    return { itemId, start: s.start, end: this.#now(), exact: true, ...this.#reached(p.positionTicks, s.runtime) };
  }

  #reached(position: number, runtime: number | null): Pick<Played, "finished" | "progress"> {
    if (!runtime) return { finished: null, progress: null };
    const progress = Math.min(1, position / runtime);
    return progress >= END ? { finished: true, progress: null } : { finished: false, progress };
  }

  watched(who: Watcher, p: Omit<HistoryPlay, "userId">): void {
    this.#all().users.set(who.id, who.name);
    if (this.#add({ ...p, userId: who.id })) this.#save();
  }

  /** Watched on the way, reported afterwards: nobody knows how long that took, only when it ended and how far it got. */
  watchedOffline(who: Watcher, item: Dto, positionTicks: number, at: number): void {
    const title = titleOf(item);
    if (!title || positionTicks / TICKS_PER_MS < SHORTEST_MS) return;
    const when = Math.min(at, this.#now());
    const reached = this.#reached(positionTicks, item.RunTimeTicks ?? null);
    this.#all().users.set(who.id, who.name);
    const play = { userId: who.id, itemId: plainId(item.Id), title, start: when, end: when, exact: true, ...reached };
    if (this.#add(play, true)) this.#save();
  }

  // ---------------------------------------------------------------- what the controller brings

  take(push: HistoryPush): void {
    const s = this.#all();
    let changed = false;
    for (const { id, name } of push.users) {
      if (s.users.get(id) === name) continue;
      s.users.set(id, name);
      changed = true;
    }
    for (const p of push.plays) changed = this.#add(p) || changed;
    if (push.until !== null && push.until !== s.until) {
      s.until = push.until;
      changed = true;
    }
    if (changed) this.#save();
  }

  /** Whether that changed anything. `counts`: long enough, whatever its two times say. */
  #add(p: HistoryPlay, counts = false): boolean {
    const s = this.#all();
    const cleared = s.cleared.get(p.userId);
    if (cleared !== undefined && (p.start ?? 0) <= cleared) return false;
    if (p.end !== null && p.end <= this.#now() - KEEP_MS) return false;
    const mine = s.views.filter((v) => v.userId === p.userId && sameTitle(v, p));
    const create = () => {
      s.views.push({ ...p, id: randomBytes(8).toString("hex"), added: this.#now() });
      return true;
    };

    const { start, end } = p;
    if (!p.exact || start === null || end === null) {
      // only that it was watched: worth nothing next to an entry that says when
      const known = mine.some((v) => start === null || v.end === null || v.end >= start - DAY);
      return known ? false : create();
    }

    // This is the time that was missing for what was only known as watched, while it was still going on.
    const vague = mine.filter((v) => !v.exact && v.end !== null && v.end >= start - MINUTE && v.end <= end + MINUTE);
    if (vague.length > 0) s.views = s.views.filter((v) => !vague.includes(v));

    const exact = mine.filter((v): v is View & { start: number; end: number } => v.exact && v.start !== null);
    // The same playback once more. The two clocks may differ a little, and one of the two may have missed a part.
    const same = exact.find((v) => {
      const shared = Math.min(v.end, end) - Math.max(v.start, start);
      return shared >= 0 && shared * 2 >= Math.min(v.end - v.start, end - start);
    });
    if (same) {
      const longer = end > same.end + MINUTE;
      const before = JSON.stringify(same);
      if (p.finished !== null && (longer || same.finished === null)) {
        same.finished = p.finished;
        same.progress = p.progress;
      }
      same.start = Math.min(same.start, start);
      same.end = Math.max(same.end, end);
      return JSON.stringify(same) !== before;
    }
    // It went on after a pause. What was watched to its end begins anew.
    const earlier = exact.find((v) => v.finished !== true && start >= v.end && start - v.end < PAUSE_MS);
    if (earlier) {
      earlier.end = end;
      if (p.finished !== null) {
        earlier.finished = p.finished;
        earlier.progress = p.progress;
      }
      return true;
    }
    if (!counts && end - start < SHORTEST_MS) return false;
    const later = exact.find((v) => p.finished !== true && v.start >= end && v.start - end < PAUSE_MS);
    if (later) {
      later.start = start;
      return true;
    }
    return create();
  }

  // ---------------------------------------------------------------- reading and deleting

  accounts(): Iterable<string> {
    const s = this.#all();
    return new Set([...s.users.keys(), ...s.cleared.keys(), ...s.views.map((v) => v.userId)]);
  }

  /** Accounts that Jellyfin does not have any more (gone-accounts.ts). */
  forget(ids: ReadonlySet<string>): void {
    const s = this.#all();
    for (const id of ids) {
      s.users.delete(id);
      s.cleared.delete(id);
    }
    s.views = s.views.filter((v) => !ids.has(v.userId));
    this.#save();
  }

  /** `userId`: only this person's. `before`: `next` of the page before. */
  page(userId: string | null, before: string | null, size: number) {
    const s = this.#all();
    const all = s.views.filter((v) => userId === null || v.userId === userId).sort(newestFirst);
    const m = /^(\d{1,16})\.([0-9a-f]{16})$/.exec(before ?? "");
    const after = m ? { start: Number(m[1]), id: m[2] as string } : null;
    const from = after ? all.findIndex((v) => newestFirst(v, after as View) > 0) : 0;
    const views = from < 0 ? [] : all.slice(from, from + size);
    const last = views.at(-1);
    return {
      views: views.map((v) => ({ ...v, person: { id: v.userId, name: s.users.get(v.userId) ?? "" } })),
      next: last && from + size < all.length ? `${last.start ?? 0}.${last.id}` : null,
    };
  }

  /** Everybody who has something in it, by name. */
  people(): Watcher[] {
    const s = this.#all();
    return [...new Set(s.views.map((v) => v.userId))]
      .map((id) => ({ id, name: s.users.get(id) ?? "" }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Deletes one person's history. Throws when that cannot be written: nobody may believe it is gone when it is not. */
  clear(userId: string): void {
    const s = this.#all();
    const before = { views: s.views, cleared: s.cleared };
    s.views = s.views.filter((v) => v.userId !== userId);
    s.cleared = new Map(s.cleared).set(userId, this.#now());
    try {
      this.#write();
    } catch (err) {
      Object.assign(s, before);
      throw err;
    }
  }
}
