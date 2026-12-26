// Whether the server's encoder gets on in the film (docs/player.md §2.7e). Pure: tests run it under Node.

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
