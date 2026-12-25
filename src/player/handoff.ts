// One-time codes for "Open" in the panel (docs/player.md §0.3 D4). The panel makes a Jellyfin session by Quick Connect,
// posts it to `/internal/handoff` and gets a code; the browser brings the code in the URL fragment and the player
// swaps it for its cookie. A code works once, for a minute, and only a few can wait at a time. A code that is never
// swapped (expired, or pushed out by newer ones) hands its Jellyfin session to `onDrop`, which signs it out, so
// unused Quick Connect sessions do not pile up in Jellyfin's device list.
import { randomBytes } from "node:crypto";

export interface Handoff {
  token: string;
  userId: string;
  deviceId: string;
  /** made for the Loge login (contracts.ts HandoffRequestSchema) */
  loge?: number | null;
}

/** A code taken out of the store; `restore` puts it back with the time it had left. */
export interface Redeemed extends Handoff {
  expiresAt: number;
}

const TTL_MS = 60_000;
const MAX_OUTSTANDING = 50;
const SWEEP_EVERY_MS = 15_000;

export class HandoffStore {
  readonly #now: () => number;
  readonly #onDrop: (h: Handoff) => void;
  readonly #codes = new Map<string, Redeemed>();
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(now: () => number, onDrop: (h: Handoff) => void = () => {}) {
    this.#now = now;
    this.#onDrop = onDrop;
  }

  issue(h: Handoff): string {
    this.#sweep();
    // Full: the oldest waiting code goes; the panel makes a new one with every click anyway.
    while (this.#codes.size >= MAX_OUTSTANDING) {
      const oldest = this.#codes.entries().next();
      if (oldest.done) break;
      this.#drop(oldest.value[0], oldest.value[1]);
    }
    const code = randomBytes(32).toString("base64url");
    this.#codes.set(code, { ...h, expiresAt: this.#now() + TTL_MS });
    this.#schedule();
    return code;
  }

  /** The session behind a code, once; null when unknown, used or expired. */
  redeem(code: string): Redeemed | null {
    const entry = this.#codes.get(code);
    if (!entry) return null;
    this.#codes.delete(code);
    if (entry.expiresAt <= this.#now()) {
      this.#onDrop(entry);
      return null;
    }
    return { ...entry };
  }

  /**
   * Puts a redeemed code back, when the swap failed for a reason that is not the code's (Jellyfin did not answer), so
   * the next try works. It keeps its expiry; one that ran out meanwhile is dropped.
   */
  restore(code: string, entry: Redeemed): void {
    if (entry.expiresAt <= this.#now() || this.#codes.size >= MAX_OUTSTANDING) {
      this.#onDrop(entry);
      return;
    }
    this.#codes.set(code, { ...entry });
    this.#schedule();
  }

  get size(): number {
    this.#sweep();
    return this.#codes.size;
  }

  #drop(code: string, entry: Redeemed): void {
    this.#codes.delete(code);
    this.#onDrop(entry);
  }

  #sweep(): void {
    const now = this.#now();
    for (const [code, e] of this.#codes) if (e.expiresAt <= now) this.#drop(code, e);
    if (this.#codes.size === 0 && this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /** Expired codes are swept while any wait, so their sessions end soon after the minute, not at the next click. */
  #schedule(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#sweep(), SWEEP_EVERY_MS);
    this.#timer.unref?.();
  }
}
