// A playback opened anew at another place gets a play session of its own at Jellyfin (docs/player.md §2.7e). Under the same
// one the pieces of both encoders would lie in one place: each cuts the film elsewhere, and where the two meet, seconds of it
// are missing. Clearing away first does not help: Jellyfin deletes two seconds after it said so, the new pieces too. The
// player keeps the id it knows; only here and at Jellyfin the other one is used.
import type { Known } from "./hls-time.ts";

/** So many playbacks of a device are remembered; one that was forgotten goes on under the name it began with. */
const KEPT = 20;

export interface Run {
  /** what the play session is called at Jellyfin */
  readonly id: string;
  /** the second it was opened at; null once the playback has ended */
  readonly at: number | null;
  readonly n: number;
  /** who looks for the pieces there right now, by the lead that is asked for: a second one waits for the same answer */
  readonly looks: Map<number, Promise<{ id: string; known: Known[] } | null>>;
}

/** Always asked with the device that is signed in: nobody else's play session can be named. */
export class Runs {
  readonly #devices = new Map<string, Map<string, Run>>();

  /** What this play session is called at Jellyfin now. */
  id(device: string, playSessionId: string): string {
    return this.#devices.get(device)?.get(playSessionId)?.id ?? playSessionId;
  }

  /** The player opens it at this second; the same as last time when it asks for the list once more. `over` is done with. */
  openedAt(device: string, playSessionId: string, at: number): { run: Run; over: string | null } {
    const was = this.#devices.get(device)?.get(playSessionId);
    if (was?.at === at) return { run: was, over: null };
    const run = this.#next(device, playSessionId, at, was, new Map());
    return { run, over: was && was.at !== null ? was.id : null };
  }

  /** The run for this place, `run` or one after it; null when the player has gone elsewhere since, or has stopped. */
  still(device: string, playSessionId: string, run: Run): Run | null {
    const now = this.#devices.get(device)?.get(playSessionId);
    return now?.looks === run.looks ? now : null;
  }

  /** Another encoder is needed for the same place. Null when the player has gone elsewhere since, or has stopped. */
  again(device: string, playSessionId: string, run: Run): Run | null {
    if (this.#devices.get(device)?.get(playSessionId) !== run) return null;
    return this.#next(device, playSessionId, run.at, run, run.looks);
  }

  /** The playback is over, and whoever still looks for a piece starts nothing any more. Its last id at Jellyfin. */
  ended(device: string, playSessionId: string): string {
    const was = this.#devices.get(device)?.get(playSessionId);
    if (!was) return playSessionId;
    // A page that comes back after its goodbye goes on, but not where Jellyfin is deleting.
    if (was.at !== null) this.#next(device, playSessionId, null, was, new Map());
    return was.id;
  }

  #next(device: string, playSessionId: string, at: number | null, was: Run | undefined, looks: Run["looks"]): Run {
    const n = was ? was.n + 1 : 0;
    const run: Run = { id: n ? `${playSessionId}-${n}` : playSessionId, at, n, looks };
    const runs = this.#devices.get(device) ?? new Map<string, Run>();
    this.#devices.set(device, runs);
    runs.delete(playSessionId);
    runs.set(playSessionId, run);
    if (runs.size > KEPT) runs.delete(runs.keys().next().value as string);
    return run;
  }
}
