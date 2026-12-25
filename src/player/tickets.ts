// Addresses for films in Loge's apps (docs/player.md §2.4.1). The video player of a phone, and a television it hands
// the film on to, only take an address: they send no `Authorization`. So `play` answers an app with addresses that carry
// a ticket in their path. HLS playlists name the next address relative to their own, so the ticket goes along by itself.
// A ticket opens one version of one title, on `/jf/`, for as long as its device is signed in. Only in memory: after a
// restart the app asks for `play` again.
import { randomBytes } from "node:crypto";
import { MEDIA_PREFIX } from "./contracts.ts";
import { plainId } from "./jellyfin.ts";
import type { MediaMatch } from "./media-paths.ts";

/** After its last use; the app's reports about the film count as use, so one that is loaded far ahead keeps it. */
export const TICKET_IDLE_MS = 60 * 60_000;
/** However much it is used: then the app asks for `play` again. */
export const TICKET_MAX_MS = 24 * 60 * 60_000;
/** After the app said it stopped: what its player still has on the way may arrive. */
export const TICKET_AFTER_STOP_MS = 5 * 60_000;
/** For one device; one more, and the one unused for longest goes. */
export const MAX_TICKETS = 20;

const PATH = new RegExp(`^${MEDIA_PREFIX}/t/([^/]*)(/.*)$`);

export interface Ticket {
  /** the device (app-devices.ts) it was made for */
  app: string;
  itemId: string;
  sourceId: string;
  playSessionId: string;
}

/** `/jf/t/<ticket>/videos/…` → the ticket and the path as without it; null for any other address. */
export function splitTicket(path: string): { ticket: string; path: string } | null {
  const m = PATH.exec(path);
  return m ? { ticket: m[1] ?? "", path: `${MEDIA_PREFIX}${m[2]}` } : null;
}

/** The address with the ticket in it. */
export const withTicket = (url: string, ticket: string): string =>
  `${MEDIA_PREFIX}/t/${ticket}${url.slice(MEDIA_PREFIX.length)}`;

/** Whether the ticket was made for this: the film itself, its playlists, segments and subtitles, no pictures. */
export function ticketFits(t: Ticket, m: MediaMatch): boolean {
  if (m.kind === "image" || plainId(m.itemId) !== t.itemId) return false;
  // Jellyfin takes the first version it finds when none is named
  return m.sourceIds.length > 0 && m.sourceIds.every((id) => plainId(id) === t.sourceId);
}

export class Tickets {
  readonly #now: () => number;
  /** ticket → what it is for, last used last */
  readonly #tickets = new Map<string, Ticket & { until: number; end: number; stopped: boolean }>();

  constructor(now: () => number) {
    this.#now = now;
  }

  issue(t: Ticket): string {
    const now = this.#now();
    for (const [k, x] of this.#tickets) if (x.until <= now) this.#tickets.delete(k);
    const own = [...this.#tickets].filter(([, x]) => x.app === t.app);
    for (const [k] of own.slice(0, Math.max(0, own.length - MAX_TICKETS + 1))) this.#tickets.delete(k);
    const ticket = randomBytes(32).toString("base64url");
    this.#tickets.set(ticket, {
      ...t,
      itemId: plainId(t.itemId),
      sourceId: plainId(t.sourceId),
      until: now + TICKET_IDLE_MS,
      end: now + TICKET_MAX_MS,
      stopped: false,
    });
    return ticket;
  }

  /** What a ticket is for; null when it is unknown or has run out. Using it keeps it for a day at most, unless the app stopped. */
  use(ticket: string): Ticket | null {
    const t = this.#tickets.get(ticket);
    if (!t) return null;
    const now = this.#now();
    this.#tickets.delete(ticket);
    if (t.until <= now) return null;
    if (!t.stopped) t.until = Math.min(now + TICKET_IDLE_MS, t.end);
    this.#tickets.set(ticket, t);
    return t;
  }

  /** The app reported that this playback goes on. What has run out or was stopped stays so. */
  keep(app: string, playSessionId: string): void {
    for (const [k, t] of [...this.#tickets]) if (t.app === app && t.playSessionId === playSessionId) this.use(k);
  }

  /** The app reported the end of this playback. */
  stop(app: string, playSessionId: string): void {
    const until = this.#now() + TICKET_AFTER_STOP_MS;
    for (const t of this.#tickets.values()) {
      if (t.app !== app || t.playSessionId !== playSessionId || t.stopped) continue;
      t.stopped = true;
      t.until = Math.min(t.until, until);
    }
  }
}
