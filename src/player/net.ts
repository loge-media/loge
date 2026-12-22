// Who is asking, and over what (docs/player.md §0.3 D6, D8). `X-Forwarded-For` and `X-Forwarded-Proto` only count when
// the socket peer is a trusted proxy: anyone else who reaches the player directly could otherwise name a new address
// in every request and get a fresh limiter bucket, or claim HTTPS. Trusted proxies are IP literals, CIDR ranges or host
// names (Loge's Caddy is `caddy` on the loge network); names are resolved and kept for a minute. A name that has never
// resolved trusts nobody; one that resolved before keeps its last answer while DNS fails, because flipping to "nobody"
// would change every visitor's scheme (and so the cookie name: everyone signed out) and merge all limiter buckets.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Context } from "hono";

export type Resolve = (host: string) => Promise<string[]>;

export const defaultResolve: Resolve = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => normalizeIp(a.address));

const RESOLVE_TTL_MS = 60_000;
/** After a failed lookup the last good answer stays, and the name is asked again this soon. */
const RETRY_AFTER_FAILURE_MS = 5_000;
/** A lookup that hangs must not hold up every request; past this it counts as failed. */
const LOOKUP_TIMEOUT_MS = 2_000;

/** `::ffff:10.0.0.1` → `10.0.0.1`, IPv6 in lower case; anything else unchanged. */
export function normalizeIp(ip: string): string {
  const lower = ip.trim().toLowerCase();
  if (lower.startsWith("::ffff:") && isIP(lower.slice(7)) === 4) return lower.slice(7);
  return lower;
}

/** An address as a number, with its family; null for anything that is not an IP literal. */
function ipNumber(ip: string): { family: 4 | 6; n: bigint } | null {
  const plain = normalizeIp(ip);
  const family = isIP(plain);
  if (family === 4) return { family, n: plain.split(".").reduce((n, o) => (n << 8n) | BigInt(Number(o)), 0n) };
  if (family !== 6) return null;
  const groups = expandIpv6(plain);
  if (!groups) return null;
  let n = 0n;
  for (const g of groups) {
    if (isIP(g) === 4) for (const o of g.split(".")) n = (n << 8n) | BigInt(Number(o));
    else n = (n << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return { family, n };
}

export interface Cidr {
  family: 4 | 6;
  base: bigint;
  bits: number;
}

/** `10.0.0.0/8`, `fd00::/8` → a range; null for anything else (an IP without `/`, a name, a bad prefix). */
export function parseCidr(value: string): Cidr | null {
  const slash = value.indexOf("/");
  if (slash < 0) return null;
  const ip = ipNumber(value.slice(0, slash));
  const prefix = value.slice(slash + 1);
  if (!ip || !/^\d{1,3}$/.test(prefix)) return null;
  const bits = Number(prefix);
  const width = ip.family === 4 ? 32 : 128;
  if (bits > width) return null;
  const shift = BigInt(width - bits);
  return { family: ip.family, base: (ip.n >> shift) << shift, bits };
}

export function inCidr(ip: string, range: Cidr): boolean {
  const a = ipNumber(ip);
  if (!a || a.family !== range.family) return false;
  const shift = BigInt((range.family === 4 ? 32 : 128) - range.bits);
  return a.n >> shift === range.base >> shift;
}

/** What `netOf` asks of the trusted proxies: is this address one of them? */
export interface Trusted {
  has(ip: string): boolean;
}

/** Addresses and ranges; `has` takes any spelling of an address. */
export class TrustedSet implements Trusted {
  readonly #ips: Set<string>;
  readonly #ranges: Cidr[];

  constructor(ips: Iterable<string> = [], ranges: Cidr[] = []) {
    this.#ips = new Set([...ips].map(normalizeIp));
    this.#ranges = ranges;
  }

  get size(): number {
    return this.#ips.size + this.#ranges.length;
  }

  has(ip: string): boolean {
    const plain = normalizeIp(ip);
    return this.#ips.has(plain) || this.#ranges.some((r) => inCidr(plain, r));
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("lookup timed out")), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });

interface CacheEntry {
  /** when to ask again */
  until: number;
  /** the last good answer; empty until a lookup succeeded */
  ips: string[];
  pending?: Promise<string[]>;
}

/** The trusted proxies of the current settings, with names re-resolved at most once a minute. */
export class TrustedProxies {
  readonly #resolve: Resolve;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  #names: string[] = [];
  #static = new TrustedSet();
  readonly #cache = new Map<string, CacheEntry>();

  constructor(resolve: Resolve, now: () => number, options: { lookupTimeoutMs?: number } = {}) {
    this.#resolve = resolve;
    this.#now = now;
    this.#timeoutMs = options.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS;
  }

  set(entries: readonly string[]): void {
    const ips: string[] = [];
    const ranges: Cidr[] = [];
    const names: string[] = [];
    for (const e of entries) {
      const range = parseCidr(e);
      if (range) ranges.push(range);
      else if (isIP(normalizeIp(e)) !== 0) ips.push(e);
      // anything with a slash that is not a range is not a host name either: it trusts nobody
      else if (!e.includes("/")) names.push(e.toLowerCase());
    }
    this.#static = new TrustedSet(ips, ranges);
    this.#names = names;
    this.#cache.clear();
  }

  get empty(): boolean {
    return this.#names.length === 0 && this.#static.size === 0;
  }

  async addresses(): Promise<Trusted> {
    if (this.#names.length === 0) return this.#static;
    const lists = await Promise.all(this.#names.map((n) => this.#lookup(n)));
    const resolved = new TrustedSet(lists.flat());
    const fixed = this.#static;
    return { has: (ip) => fixed.has(ip) || resolved.has(ip) };
  }

  async #lookup(name: string): Promise<string[]> {
    const now = this.#now();
    const hit = this.#cache.get(name);
    // Concurrent requests share one lookup; until it ends the old answer could be stale, so they wait for it (for at
    // most the lookup timeout).
    if (hit?.pending) return hit.pending;
    if (hit && now < hit.until) return hit.ips;
    const last = hit?.ips ?? [];
    const pending = withTimeout(this.#resolve(name), this.#timeoutMs)
      .then((ips) => ips.filter((ip) => isIP(normalizeIp(ip)) !== 0).map(normalizeIp))
      .catch(() => [] as string[])
      .then((ips) => {
        const ok = ips.length > 0;
        this.#cache.set(name, {
          until: this.#now() + (ok ? RESOLVE_TTL_MS : RETRY_AFTER_FAILURE_MS),
          ips: ok ? ips : last,
        });
        return ok ? ips : last;
      });
    this.#cache.set(name, { until: 0, ips: last, pending });
    return pending;
  }
}

/** The TCP peer from @hono/node-server's bindings; tests pass `{ incoming: { socket: { remoteAddress } } }`. */
export function socketPeer(c: Context): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const remote = env?.incoming?.socket?.remoteAddress;
  return remote && isIP(normalizeIp(remote)) !== 0 ? normalizeIp(remote) : null;
}

export interface Net {
  /** the socket peer, `unknown` without one */
  peer: string;
  /** the client: the peer, or the rightmost untrusted `X-Forwarded-For` entry when the peer is a trusted proxy */
  ip: string;
  /** the request arrived as HTTPS as far as the player can tell */
  https: boolean;
  /** `<proto>://<Host>`, what a same-origin `Origin` header must be */
  origin: string;
  host: string;
}

/** Works out `Net` for a request. `always` means the operator says every request is HTTPS (cookies.secure). */
export function netOf(c: Context, trusted: Trusted, secure: "auto" | "always"): Net {
  const peer = socketPeer(c);
  const viaProxy = peer !== null && trusted.has(peer);
  let ip = peer ?? "unknown";
  if (viaProxy) {
    const hops = (c.req.header("x-forwarded-for") ?? "")
      .split(",")
      .map((s) => normalizeIp(s))
      .filter(Boolean);
    // From the right: skip our own proxies; the first address they did not add themselves is the client's.
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = hops[i] ?? "";
      if (isIP(hop) === 0) break;
      ip = hop;
      if (!trusted.has(hop)) break;
    }
  }
  const proto = viaProxy ? (c.req.header("x-forwarded-proto") ?? "").split(",")[0]?.trim().toLowerCase() : "";
  const https = secure === "always" || proto === "https";
  const host = hostOf(c);
  return { peer: peer ?? "unknown", ip, https, origin: `${https ? "https" : "http"}://${host}`, host };
}

/** The `Host` header in lower case (the URL's host when there is none, as in tests). */
export function hostOf(c: Context): string {
  const header = c.req.header("host");
  if (header) return header.trim().toLowerCase();
  try {
    return new URL(c.req.url).host.toLowerCase();
  } catch {
    return "";
  }
}

/** The key for rate limits: IPv4 as is, IPv6 by its /64, since one household or phone gets a whole /64. */
export function limitKey(address: string): string {
  const ip = normalizeIp(address);
  if (isIP(ip) !== 6) return ip;
  const groups = expandIpv6(ip);
  return groups ? `${groups.slice(0, 4).join(":")}::/64` : ip;
}

function expandIpv6(ip: string): string[] | null {
  const zone = ip.indexOf("%");
  const plain = zone >= 0 ? ip.slice(0, zone) : ip;
  const [head = "", tail] = plain.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  // An embedded IPv4 tail counts as two groups.
  const last = right.length ? right[right.length - 1] : left[left.length - 1];
  const v4 = last && isIP(last) === 4 ? 1 : 0;
  const missing = 8 - left.length - right.length - v4;
  if (tail === undefined && missing !== 0) return null;
  const all = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right];
  return all.map((g) => (isIP(g) === 4 ? g : g.padStart(4, "0")));
}
