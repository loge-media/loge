// Brings the player what Jellyfin knows about who watched what (docs/player.md §2.7g). Jellyfin's activity log has every
// playback of every app with its time, but only for administrators and only for 30 days; the player has no such right, so
// the controller reads it. How far somebody got is not in the log: that is in what Jellyfin keeps for the title, and only
// for the last time it was played.
import { type Ctx, type Outcome, ok } from "../ctx.ts";
import { HttpError, json } from "../http.ts";
import {
  HISTORY_CHUNK,
  type HistoryPlay,
  type HistoryPush,
  HistoryStateSchema,
  type HistoryTitle,
} from "../player/contracts.ts";
import { apiKey, jfHeaders } from "./jellyfin.ts";
import { internalUrl, playerAuth } from "./player.ts";

const MINUTE = 60_000;
/** Read again each time, for a playback that began long before it ended. */
const OVERLAP_MS = 24 * 60 * MINUTE;
/** An app that vanished says no "stop". After so long without a word it is over. */
const GONE_MS = 10 * MINUTE;
const LOG_PAGE = 500;
const LOG_PAGES = 60;
const IDS_AT_ONCE = 50;
/** What Jellyfin only knows as watched, from before its log: so many of each person's latest. */
const OLD_ONES = 500;
const TICKS_PER_MS = 10_000;

interface LogEntry {
  Id: number;
  Type: string;
  ItemId?: string | null;
  UserId?: string;
  Date: string;
}
interface Item {
  Id: string;
  Type?: string;
  Name?: string;
  ProductionYear?: number | null;
  SeriesName?: string | null;
  ParentIndexNumber?: number | null;
  IndexNumber?: number | null;
  RunTimeTicks?: number | null;
  UserData?: { Played?: boolean; PlaybackPositionTicks?: number; LastPlayedDate?: string | null };
}
export interface Span {
  userId: string;
  itemId: string;
  start: number;
  /** null: no "stop" in the log */
  end: number | null;
  /** the last time this person played this title */
  last: boolean;
}

const plain = (id: string) => id.replaceAll("-", "").toLowerCase();

/** The log's starts and stops as playbacks. A start that another one follows without a stop says too little. */
export function spans(log: LogEntry[]): Span[] {
  const out: Span[] = [];
  const open = new Map<string, Span>();
  const latest = new Map<string, Span>();
  for (const e of [...log].sort((a, b) => Date.parse(a.Date) - Date.parse(b.Date) || a.Id - b.Id)) {
    if (!e.ItemId || !e.UserId) continue;
    const [userId, itemId, at] = [plain(e.UserId), plain(e.ItemId), Date.parse(e.Date)];
    const key = `${userId}:${itemId}`;
    if (e.Type === "VideoPlayback") {
      const span: Span = { userId, itemId, start: at, end: null, last: true };
      const before = latest.get(key);
      if (before) before.last = false;
      open.set(key, span);
      latest.set(key, span);
      out.push(span);
    } else if (e.Type === "VideoPlaybackStopped") {
      const span = open.get(key);
      if (span) span.end = at;
      open.delete(key);
    }
  }
  return out.filter((s) => s.end !== null || s.last);
}

function titleOf(i: Item): HistoryTitle | null {
  if (i.Type !== "Movie" && i.Type !== "Episode") return null;
  const episode = i.Type === "Episode";
  return {
    kind: i.Type,
    name: (i.Name ?? "").slice(0, 300),
    year: i.ProductionYear ?? null,
    seriesName: episode ? (i.SeriesName?.slice(0, 300) ?? null) : null,
    season: episode ? (i.ParentIndexNumber ?? null) : null,
    episode: episode ? (i.IndexNumber ?? null) : null,
  };
}

const lastPlayed = (i: Item): number | null => {
  const at = Date.parse(i.UserData?.LastPlayedDate ?? "");
  return Number.isNaN(at) ? null : at;
};

const progressOf = (i: Item): number | null => {
  const position = i.UserData?.PlaybackPositionTicks;
  return position && i.RunTimeTicks ? Math.min(1, position / i.RunTimeTicks) : null;
};

/** One playback for the player; null when it is still going on or Jellyfin says too little about it. */
export function playOf(s: Span, item: Item, now: number): HistoryPlay | null {
  const title = titleOf(item);
  if (!title) return null;
  const said = lastPlayed(item);
  const length = (item.RunTimeTicks ?? 0) / TICKS_PER_MS;
  let { end } = s;
  if (end === null) {
    if (said === null || said < s.start || now - said < GONE_MS) return null;
    // a date so much later is not this playback's: the title was marked as watched
    if (said - s.start > length + 6 * 60 * MINUTE) return null;
    end = said;
  }
  // Jellyfin's data for the title is this playback's only when nothing has touched it since.
  const current = s.last && said !== null && Math.abs(said - end) <= MINUTE;
  const progress = current ? progressOf(item) : null;
  let finished: boolean | null = null;
  if (progress !== null) finished = false;
  else if (current && !item.UserData?.Played) finished = false;
  // At its beginning and watched: either to the end just now, or once before and only begun this time.
  else if (current && end - s.start >= length * 0.05) finished = true;
  return { userId: s.userId, itemId: s.itemId, title, start: s.start, end, exact: true, finished, progress };
}

export async function sync(ctx: Ctx): Promise<Outcome> {
  const J = ctx.url("jellyfin");
  const h = jfHeaders(await apiKey(ctx));
  const player = `${internalUrl(ctx)}/internal/history`;
  const headers = playerAuth(ctx);
  const { until } = HistoryStateSchema.parse(await json(player, { headers, timeoutMs: 10_000 }));
  const users = (await json<{ Id: string; Name: string }[]>(`${J}/Users`, { headers: h })).map((u) => ({
    id: plain(u.Id),
    name: u.Name.slice(0, 256),
  }));

  // 1. The log, newest first. A new entry in between moves the others back: some come twice, none is missed.
  const log = new Map<number, LogEntry>();
  const since = until === null ? "" : `&minDate=${new Date(until - OVERLAP_MS).toISOString()}`;
  for (let page = 0; page < LOG_PAGES; page++) {
    const url = `${J}/System/ActivityLog/Entries?hasUserId=true&limit=${LOG_PAGE}&startIndex=${page * LOG_PAGE}${since}`;
    const { Items } = await json<{ Items: LogEntry[] }>(url, { headers: h });
    for (const e of Items) if (e.Type.startsWith("VideoPlayback")) log.set(e.Id, e);
    if (Items.length < LOG_PAGE) break;
  }
  const newest = [...log.values()].reduce((max, e) => Math.max(max, Date.parse(e.Date)), until ?? 0);

  // 2. The titles' names, and how far the last playback got. What the player has already is left out
  // (a minute is told twice, for entries that reached the log out of order).
  const known = new Set(users.map((u) => u.id));
  const fresh = spans([...log.values()]).filter(
    (s) => known.has(s.userId) && (s.end === null || until === null || s.end > until - MINUTE),
  );
  const plays: HistoryPlay[] = [];
  for (const { id } of users) {
    const mine = fresh.filter((s) => s.userId === id);
    const items = await itemsOf(J, h, id, [...new Set(mine.map((s) => s.itemId))]);
    for (const s of mine) {
      const item = items.get(s.itemId);
      const play = item && playOf(s, item, Date.now());
      if (play) plays.push(play);
    }
  }
  // 3. The first time only: what was watched before the log begins. After the rest, so the player can tell what is new.
  if (until === null) for (const { id } of users) plays.push(...(await oldOnes(J, h, id)));

  for (let i = 0; i === 0 || i < plays.length; i += HISTORY_CHUNK) {
    const last = i + HISTORY_CHUNK >= plays.length;
    const body: HistoryPush = {
      users,
      plays: plays.slice(i, i + HISTORY_CHUNK),
      // only once everything is there: a run that breaks off begins again
      until: last ? newest : null,
    };
    await json(player, { headers, body, timeoutMs: 20_000 });
  }
  return ok(plays.length ? `${plays.length} playback(s) from Jellyfin` : "nothing new");
}

async function itemsOf(
  J: string,
  h: Record<string, string>,
  userId: string,
  ids: string[],
): Promise<Map<string, Item>> {
  const found = new Map<string, Item>();
  for (let i = 0; i < ids.length; i += IDS_AT_ONCE) {
    const some = ids.slice(i, i + IDS_AT_ONCE);
    const url = `${J}/Items?userId=${userId}&ids=${some.join(",")}&enableUserData=true&enableImages=false`;
    for (const item of (await json<{ Items: Item[] }>(url, { headers: h })).Items) found.set(plain(item.Id), item);
    // A list leaves some out that are there, such as another version of a film.
    for (const id of some.filter((x) => !found.has(x))) {
      const item = await json<Item>(`${J}/Items/${id}?userId=${userId}`, { headers: h }).catch((e: unknown) => {
        if (e instanceof HttpError && e.status === 404) return undefined;
        throw e;
      });
      if (item) found.set(id, item);
    }
  }
  return found;
}

async function oldOnes(J: string, h: Record<string, string>, userId: string): Promise<HistoryPlay[]> {
  const out: HistoryPlay[] = [];
  for (const filter of ["IsPlayed", "IsResumable"]) {
    const url = `${J}/Items?userId=${userId}&recursive=true&includeItemTypes=Movie,Episode&filters=${filter}&sortBy=DatePlayed&sortOrder=Descending&limit=${OLD_ONES}&enableUserData=true&enableImages=false`;
    for (const item of (await json<{ Items: Item[] }>(url, { headers: h, timeoutMs: 120_000 })).Items) {
      const title = titleOf(item);
      if (!title) continue;
      const at = lastPlayed(item);
      const progress = progressOf(item);
      // resumed after it was watched once: the second list has it, too
      const finished = progress === null && item.UserData?.Played === true;
      if (filter === "IsPlayed" && !finished) continue;
      out.push({ userId, itemId: plain(item.Id), title, start: at, end: at, exact: false, finished, progress });
    }
  }
  return out;
}
