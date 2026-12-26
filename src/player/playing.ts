// Which films Loge's player is showing right now, so that converting for a download makes way (docs/player.md §2.4.6).
// Only what the player itself hears: `play` and the reports every ten seconds.
import type { PlayMethod } from "./contracts.ts";

/** Without a sign of life for so long, the film is over, or paused for good. */
export const PLAYING_MS = 2 * 60_000;

interface Film {
  /** Jellyfin converts the picture for it */
  encoded: boolean;
  /** it comes from the internet */
  remote: boolean;
  until: number;
}

export class Playing {
  readonly #now: () => number;
  /** play session → film */
  readonly #films = new Map<string, Film>();
  /** called when something begins or ends */
  onChange: () => void = () => {};

  constructor(now: () => number) {
    this.#now = now;
  }

  opened(playSessionId: string, film: Omit<Film, "until">): void {
    this.#films.set(playSessionId, { ...film, until: this.#now() + PLAYING_MS });
    this.onChange();
  }

  reported(playSessionId: string, r: { event: "start" | "progress" | "stop"; isPaused: boolean; method: PlayMethod }) {
    if (r.event === "stop") {
      if (this.#films.delete(playSessionId)) this.onChange();
      return;
    }
    if (r.isPaused) return;
    // One that was opened before this process started: where it comes from is not known then.
    const film = this.#films.get(playSessionId) ?? { encoded: r.method === "Transcode", remote: false };
    this.opened(playSessionId, film);
  }

  /** Whether a conversion has to wait: for the encoder, or for the line to the internet when it needs that itself. */
  blocks(remote: boolean): boolean {
    const now = this.#now();
    for (const [id, f] of this.#films) if (f.until <= now) this.#films.delete(id);
    return [...this.#films.values()].some((f) => f.encoded || (remote && f.remote));
  }
}
