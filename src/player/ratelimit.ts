// In-memory limiters for sign-in and browser reports. One process serves one household, so memory is the right store;
// maps are bounded so a flood of made-up user names can't grow them without limit. Jellyfin made by Loge has no
// lockout at all, so these are the only brute-force protection there; an adopted Jellyfin may lock an account after a
// few wrong passwords, so the forwarding limit stops passing guesses on before that (docs/player.md §0.3 D8).
//
// The limits, per 15 minutes unless said otherwise:
// - one address and user name: 4 wrong passwords, then that pair waits 15 minutes;
// - one user name from addresses it was never signed in from: 4 passed to Jellyfin (so a lockout of 5 or more is
//   never set off by them), 10 an hour; then those addresses wait 15 minutes, or an hour;
// - one address over all user names: 30 an hour, then an hour.
// Limits per user name alone would let anyone lock a member out for good by typing four wrong passwords for their
// name every 15 minutes. So an address that signed in as that user in the last 30 days is "known" for that name: the
// per-name limits do not stop it, only its own per-address ones do (the first rule is what holds it, which is why it
// is not higher than the second; the name's limit is not raised either, or guesses from elsewhere alone could set off
// a lockout of 5). Trade-off: someone who shares a known address (the same household router, the same IPv6 /64) gets
// that address's own 4 guesses per 15 minutes for the name even while the name is blocked for everyone else; and
// Jellyfin may see more than 4 wrong passwords in a row when guesses from elsewhere and a member's own typos from a
// known address add up (each known address adds at most 4). A known address's failures still count toward the name's
// limits, so they stop the others sooner. The known addresses live in memory and start over with the process.
//
// Visitors at home (household.ts `placeOf`) have the per-name limits to themselves: whatever comes from outside does not
// use them up, so nobody out there can keep a member from signing in at home, also right after a restart. They are not
// exempt like a known address: one device at home can take many addresses, and a PIN of four digits is soon guessed.

const MINUTE = 60_000;
/** Answer when parallel attempts already fill a budget, or the limiter is full of active blocks. */
const BUSY_RETRY_S = 60;

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

export type LimitResult = { blocked: false } | { blocked: true; retryAfterS: number };

export interface LoginLimiterOptions {
  now?: () => number;
  /** Failures per client IP and user name before the block (4 → 15 min). */
  ipUserMax?: number;
  ipUserBlockMs?: number;
  /** Failures per user name within the window, from addresses not known for it (10 per hour → 1 h). */
  userMax?: number;
  userWindowMs?: number;
  userBlockMs?: number;
  /** Failures per client IP within the window, over all user names (30 per hour → 1 h). */
  ipMax?: number;
  ipWindowMs?: number;
  ipBlockMs?: number;
  /**
   * Failures per user name that are still passed to Jellyfin within the window from addresses not known for it (4 per
   * 15 min, then 15 min none).
   */
  forwardMax?: number;
  forwardWindowMs?: number;
  forwardBlockMs?: number;
  /** How long a good sign-in makes its address known for that user name (30 days), and how many pairs are kept. */
  knownMs?: number;
  maxKnown?: number;
  /** Per map. Entries with an active block or an attempt in flight are never evicted. */
  maxEntries?: number;
}

/** One login attempt that passed the limiter. Settle it exactly once; later calls are no-ops. */
export interface LoginAttempt {
  /** Wrong credentials: counts toward every limit. */
  fail(): void;
  /** Right credentials: ends the IP+username streak and makes the address known for the name. The windows stay. */
  succeed(): void;
  /** No verdict (Jellyfin unreachable, request rejected before the call): counts nothing. */
  release(): void;
}

export type LoginGate =
  | { blocked: false; attempt: LoginAttempt }
  | { blocked: true; retryAfterS: number; reason: "rate-limit" | "in-flight" | "limiter-full" };

/** Consecutive failures of one IP and username; a quiet period as long as the block ends the streak. */
interface Streak {
  failures: number;
  lastFailureAt: number;
  blockedUntil: number;
  pending: number;
}

/** Failure times within a sliding window (per username, per client IP). */
interface Window {
  failures: number[];
  blockedUntil: number;
  pending: number;
}

interface WindowRule {
  max: number;
  windowMs: number;
  blockMs: number;
}

type Entry = Streak | Window;

function isIdle(entry: Entry, now: number): boolean {
  return entry.pending === 0 && entry.blockedUntil <= now;
}

/**
 * Makes room for one more key. Oldest first: an entry without recent failures, else any idle one. An active block
 * or an attempt in flight is never dropped, so a flood of junk usernames can't wash out a block (fail closed).
 */
function evict<E extends Entry>(map: Map<string, E>, now: number, empty: (e: E) => boolean): boolean {
  let fallback: string | undefined;
  for (const [key, entry] of map) {
    if (!isIdle(entry, now)) continue;
    if (empty(entry)) {
      map.delete(key);
      return true;
    }
    fallback ??= key;
  }
  if (fallback === undefined) return false;
  map.delete(fallback);
  return true;
}

export class LoginLimiter {
  readonly #now: () => number;
  readonly #ipUserMax: number;
  readonly #ipUserBlockMs: number;
  readonly #user: WindowRule;
  readonly #ip: WindowRule;
  readonly #forward: WindowRule;
  readonly #maxEntries: number;
  readonly #knownMs: number;
  readonly #maxKnown: number;
  /** `ip\nname` → time of the last good sign-in */
  readonly #known = new Map<string, number>();
  readonly #pairs = new Map<string, Streak>();
  readonly #users = new Map<string, Window>();
  readonly #ips = new Map<string, Window>();
  readonly #forwards = new Map<string, Window>();

  constructor(options: LoginLimiterOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#ipUserMax = options.ipUserMax ?? 4;
    this.#ipUserBlockMs = options.ipUserBlockMs ?? 15 * MINUTE;
    this.#user = {
      max: options.userMax ?? 10,
      windowMs: options.userWindowMs ?? 60 * MINUTE,
      blockMs: options.userBlockMs ?? 60 * MINUTE,
    };
    this.#ip = {
      max: options.ipMax ?? 30,
      windowMs: options.ipWindowMs ?? 60 * MINUTE,
      blockMs: options.ipBlockMs ?? 60 * MINUTE,
    };
    this.#forward = {
      max: options.forwardMax ?? 4,
      windowMs: options.forwardWindowMs ?? 15 * MINUTE,
      blockMs: options.forwardBlockMs ?? 15 * MINUTE,
    };
    this.#maxEntries = options.maxEntries ?? 10_000;
    this.#knownMs = options.knownMs ?? 30 * 24 * 60 * MINUTE;
    this.#maxKnown = options.maxKnown ?? 10_000;
  }

  /**
   * Checks and reserves in one step. Attempts still waiting for Jellyfin count as failures, so a burst of parallel
   * guesses can't get more of them past a limit than sequential ones would. `home`: the visitor surely is at home.
   */
  begin(ip: string, username: string, home = false): LoginGate {
    const now = this.#now();
    const typed = normalize(username);
    const pairKey = `${ip}\n${typed}`;
    // the per-name limits: one count for home, one for everywhere else
    const name = `${home ? "home" : "away"}\n${typed}`;
    const pair = this.#pairs.get(pairKey);
    const client = this.#ips.get(ip);
    // A known address is not stopped by the per-name limits (see the top of this file); its failures still count there.
    const lastGood = this.#known.get(pairKey);
    const known = lastGood !== undefined && now - lastGood < this.#knownMs;
    const user = known ? undefined : this.#users.get(name);
    const forward = known ? undefined : this.#forwards.get(name);

    const until = Math.max(
      pair?.blockedUntil ?? 0,
      user?.blockedUntil ?? 0,
      client?.blockedUntil ?? 0,
      forward?.blockedUntil ?? 0,
    );
    if (until > now) return { blocked: true, retryAfterS: Math.ceil((until - now) / 1000), reason: "rate-limit" };

    const full =
      (pair !== undefined && this.#streak(pair, now) + pair.pending >= this.#ipUserMax) ||
      (user !== undefined && recent(user, now, this.#user) + user.pending >= this.#user.max) ||
      (client !== undefined && recent(client, now, this.#ip) + client.pending >= this.#ip.max) ||
      (forward !== undefined && recent(forward, now, this.#forward) + forward.pending >= this.#forward.max);
    if (full) return { blocked: true, retryAfterS: BUSY_RETRY_S, reason: "in-flight" };

    const p = this.#take(
      this.#pairs,
      pairKey,
      now,
      () => ({ failures: 0, lastFailureAt: 0, blockedUntil: 0, pending: 0 }),
      (e) => this.#streak(e, now) === 0,
    );
    const u = p && this.#takeWindow(this.#users, name, now, this.#user);
    const c = u && this.#takeWindow(this.#ips, ip, now, this.#ip);
    const f = c && this.#takeWindow(this.#forwards, name, now, this.#forward);
    if (!p || !u || !c || !f) return { blocked: true, retryAfterS: BUSY_RETRY_S, reason: "limiter-full" };

    p.pending += 1;
    u.pending += 1;
    c.pending += 1;
    f.pending += 1;
    let open = true;
    const settle = (verdict: () => void) => {
      if (!open) return;
      open = false;
      p.pending -= 1;
      u.pending -= 1;
      c.pending -= 1;
      f.pending -= 1;
      verdict();
    };

    return {
      blocked: false,
      attempt: {
        fail: () =>
          settle(() => {
            const at = this.#now();
            p.failures = this.#streak(p, at) + 1;
            p.lastFailureAt = at;
            if (p.failures >= this.#ipUserMax) p.blockedUntil = at + this.#ipUserBlockMs;
            addFailure(u, at, this.#user);
            addFailure(c, at, this.#ip);
            addFailure(f, at, this.#forward);
            touch(this.#pairs, pairKey, p);
            touch(this.#users, name, u);
            touch(this.#ips, ip, c);
            touch(this.#forwards, name, f);
          }),
        succeed: () =>
          settle(() => {
            p.failures = 0;
            p.blockedUntil = 0;
            boundedSet(this.#known, pairKey, this.#now(), this.#maxKnown);
            // Jellyfin resets its own failure count on a good sign-in, so the forwarding budget starts again too.
            f.failures = [];
          }),
        release: () => settle(() => {}),
      },
    };
  }

  #streak(entry: Streak, now: number): number {
    return now - entry.lastFailureAt < this.#ipUserBlockMs ? entry.failures : 0;
  }

  #takeWindow(map: Map<string, Window>, key: string, now: number, rule: WindowRule): Window | null {
    return this.#take(
      map,
      key,
      now,
      () => ({ failures: [], blockedUntil: 0, pending: 0 }),
      (e) => recent(e, now, rule) === 0,
    );
  }

  #take<E extends Entry>(
    map: Map<string, E>,
    key: string,
    now: number,
    create: () => E,
    empty: (e: E) => boolean,
  ): E | null {
    const found = map.get(key);
    if (found) {
      touch(map, key, found);
      return found;
    }
    if (map.size >= this.#maxEntries && !evict(map, now, empty)) return null;
    const entry = create();
    map.set(key, entry);
    return entry;
  }
}

/** Failures within the rule's window, after dropping the older ones. */
function recent(entry: Window, now: number, rule: WindowRule): number {
  if (entry.failures.length > 0 && now - (entry.failures[0] ?? now) >= rule.windowMs) {
    entry.failures = entry.failures.filter((t) => now - t < rule.windowMs);
  }
  return entry.failures.length;
}

function addFailure(entry: Window, now: number, rule: WindowRule): void {
  recent(entry, now, rule);
  entry.failures.push(now);
  if (entry.failures.length >= rule.max) {
    entry.failures = [];
    entry.blockedUntil = now + rule.blockMs;
  }
}

/** Moves the key to the young end of the map's insertion order. */
function touch<E>(map: Map<string, E>, key: string, entry: E): void {
  map.delete(key);
  map.set(key, entry);
}

function normalize(username: string): string {
  return username.trim().toLowerCase();
}

/** Fixed-window budget per key, e.g. browser report lines per session or per IP. */
export class WindowLimiter {
  readonly #now: () => number;
  readonly #windowMs: number;
  readonly #maxEntries: number;
  readonly #windows = new Map<string, { start: number; used: number }>();

  constructor(options: { windowMs?: number; now?: () => number; maxEntries?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#windowMs = options.windowMs ?? MINUTE;
    this.#maxEntries = options.maxEntries ?? 10_000;
  }

  /** Takes `amount` from the key's budget of `max` per window, or nothing if that would exceed it. */
  take(key: string, amount: number, max: number): LimitResult {
    const now = this.#now();
    const current = this.#windows.get(key);
    const window = current && now - current.start < this.#windowMs ? current : { start: now, used: 0 };
    if (window.used + amount > max) {
      return { blocked: true, retryAfterS: Math.max(1, Math.ceil((window.start + this.#windowMs - now) / 1000)) };
    }
    boundedSet(this.#windows, key, { start: window.start, used: window.used + amount }, this.#maxEntries);
    return { blocked: false };
  }
}
