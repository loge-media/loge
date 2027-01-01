// Who opened a playback. All tabs of a browser share one session: when somebody else signs in from another tab, a film that
// still runs reports with their account. It is not theirs: not its position, and not in their history.
import type { Session } from "./session.ts";

/** The ones without a report for longest go first. */
const MAX_PLAYBACKS = 200;

type Opener = Pick<Session, "userId" | "deviceId">;

export class Openers {
  /** play session → who opened it, and as which device */
  readonly #playbacks = new Map<string, Opener>();

  opened(playSessionId: string, { userId, deviceId }: Opener): void {
    this.#playbacks.delete(playSessionId);
    this.#playbacks.set(playSessionId, { userId, deviceId });
    if (this.#playbacks.size > MAX_PLAYBACKS) this.#playbacks.delete(this.#playbacks.keys().next().value as string);
  }

  /** One that was opened before this process started belongs to whoever reports it first. */
  of(playSessionId: string, reporter: Opener): Opener {
    const opener = this.#playbacks.get(playSessionId) ?? reporter;
    this.opened(playSessionId, opener);
    return opener;
  }
}
