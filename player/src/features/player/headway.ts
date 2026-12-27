// Whether the server's encoder gets on in the film, and how long to try for its next piece (docs/player.md §2.7e). Pure: tests
// run it under Node.

/** An encoder that is this long at the same place hangs. */
const STUCK_MS = 20_000;

export class Headway {
  #reached: number | null = null;
  #movedAt = Number.NEGATIVE_INFINITY;

  /** What the server says now, null when it says nothing. Answers whether the encoder has moved since the last time. */
  note(reached: number | null | undefined, now: number): boolean {
    if (reached === null || reached === undefined || reached === this.#reached) return false;
    this.#reached = reached;
    this.#movedAt = now;
    return true;
  }

  works(now: number): boolean {
    return now - this.#movedAt < STUCK_MS;
  }
}

/** Nobody waits longer for the next piece of a film, however busy the server is. */
const PIECE_MS = 10 * 60_000;
const TRIES = 3;

/** Requests for a piece that failed for good, one after the other. */
export class Retries {
  readonly #headway = new Headway();
  #failed = 0;
  #since: number | null = null;

  /** Before the next try, in ms. */
  get pause(): number {
    return this.#failed < TRIES ? 2000 * (this.#failed + 1) : 0;
  }

  /** One failed. Whether to try again: a few times for a dropped connection, and as long as the encoder gets on. */
  again(reached: number | null | undefined, now: number): boolean {
    this.#since ??= now;
    const works = this.#headway.note(reached, now) && now - this.#since < PIECE_MS;
    this.#failed = works ? 0 : this.#failed + 1;
    return this.#failed <= TRIES;
  }

  /** One came. */
  came(): void {
    this.#failed = 0;
    this.#since = null;
  }
}
