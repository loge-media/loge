// May this user see this title? Jellyfin checks nothing on static streams and subtitles, so whoever knows an id could play
// a title from a library that is not shared with them. The pass-through asks Jellyfin as the user, and remembers a yes
// for a few minutes: a film played over HLS asks for a segment every few seconds.
import { UpstreamError } from "./http.ts";
import { type JellyfinClient, plainId } from "./jellyfin.ts";
import { authOf, type Session } from "./session.ts";

const REMEMBER_MS = 5 * 60_000;
const MAX_ENTRIES = 5_000;

export class ItemAccess {
  readonly #jellyfin: JellyfinClient;
  readonly #now: () => number;
  /** `user:item` → until when the yes holds; never a no, so a title shared just now plays at once */
  readonly #seen = new Map<string, number>();

  constructor(jellyfin: JellyfinClient, now: () => number) {
    this.#jellyfin = jellyfin;
    this.#now = now;
  }

  /** Throws `UpstreamError` when Jellyfin gives no answer, 401 for a session that ended, 403 for one it refuses now. */
  async allowed(session: Session, ip: string, itemId: string): Promise<boolean> {
    const id = plainId(itemId);
    const key = `${session.userId}:${id}`;
    if ((this.#seen.get(key) ?? 0) > this.#now()) return true;
    try {
      await this.#jellyfin.call("GET", `/Items/${id}`, authOf(session, ip), { query: { userId: session.userId } });
    } catch (err) {
      if (err instanceof UpstreamError && err.status === 404) {
        this.#seen.delete(key);
        return false;
      }
      throw err;
    }
    this.#seen.delete(key);
    this.#seen.set(key, this.#now() + REMEMBER_MS);
    if (this.#seen.size > MAX_ENTRIES) {
      const oldest = this.#seen.keys().next();
      if (!oldest.done) this.#seen.delete(oldest.value);
    }
    return true;
  }
}
