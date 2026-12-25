// The player's session: the Jellyfin user's token and who they are, in one sealed cookie (docs/player.md D6).
// The browser never holds the token itself. `__Host-loge-player` on HTTPS, `loge-player` on plain HTTP, and only the
// name that fits the scheme is read, so a cookie set over plain HTTP can't stand in for the Secure one. The token is
// re-checked against Jellyfin's `/Users/Me` at most every five minutes: 401 ends the session, an outage does not. A 403
// ends a browser's, and only holds up an app's (security.ts).
import { createHash, randomBytes } from "node:crypto";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { UpstreamError } from "./http.ts";
import type { Auth, JellyfinClient, JellyfinUser } from "./jellyfin.ts";
import type { Logger } from "./log.ts";
import { createSealer, type Sealer } from "./seal.ts";

export const SECURE_COOKIE = "__Host-loge-player";
export const PLAIN_COOKIE = "loge-player";
/** `tag` on Loge Desktop: a browser sends cookies to every port, so two installs on one computer need two names. */
export const cookieName = (https: boolean, tag = ""): string => (https ? SECURE_COOKIE : PLAIN_COOKIE) + tag;
/** From the token of its internal listener, which the player and the panel both know and nobody else has. */
export const cookieTag = (token: string): string => `-${createHash("sha256").update(token).digest("hex").slice(0, 12)}`;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** The cookie lasts 180 days and slides: it is re-sealed once its seal is older than a day. */
export const SESSION_MAX_AGE_MS = 180 * DAY;
export const RESEAL_AFTER_MS = DAY;
export const CHECK_EVERY_MS = 5 * MINUTE;

export const SessionSchema = z.object({
  v: z.literal(1),
  token: z.string().min(1).max(512),
  userId: z.string().regex(/^[0-9a-f]{32}$/),
  name: z.string().min(1).max(256),
  isAdmin: z.boolean(),
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
  /** the browser family (or the name of an app's device) sent as `Device=`, so Jellyfin's device list stays the same for this sign-in */
  device: z.string().min(1).max(64),
  /** when Jellyfin last confirmed the token (ms) */
  checkedAt: z.number().int().nonnegative(),
  /** when this value was sealed (ms); drives the daily re-seal and the 180-day limit */
  issuedAt: z.number().int().nonnegative(),
  /**
   * Made with the Loge login: the panel's count of its passwords then. Null for any other sign-in, absent in a session
   * from before there was a count, which can be either.
   */
  loge: z.number().int().nonnegative().nullable().optional(),
});
export type Session = z.infer<typeof SessionSchema>;

/** A device id for one sign-in, so Jellyfin lists each browser on its own. */
export const newDeviceId = (): string => randomBytes(18).toString("base64url");

/** Key for the token caches; never logged. */
export const tokenHash = (token: string): string => createHash("sha256").update(token).digest("hex").slice(0, 32);

export const authOf = (s: Session, ip?: string): Auth => ({
  token: s.token,
  device: s.device,
  deviceId: s.deviceId,
  ...(ip ? { ip } : {}),
});

/**
 * One sealing key per cookie name (the name is the seal's purpose), so a value issued as the Secure cookie does not
 * open when it is replayed under the plain name over HTTP, and the other way round.
 */
export interface SessionSealers {
  for(https: boolean): Sealer;
}

export function sessionSealers(secret: string): SessionSealers {
  const plain = createSealer(secret, PLAIN_COOKIE);
  const secure = createSealer(secret, SECURE_COOKIE);
  return { for: (https) => (https ? secure : plain) };
}

/** Opens the cookie that fits the scheme. Anything forged, expired or from an older secret is simply no session. */
export function readSession(
  c: Context,
  sealers: SessionSealers,
  https: boolean,
  now: number,
  tag = "",
): Session | null {
  const value = getCookie(c, cookieName(https, tag));
  if (!value || value.length > 4096) return null;
  const parsed = SessionSchema.safeParse(sealers.for(https).unseal(value));
  if (!parsed.success) return null;
  const age = now - parsed.data.issuedAt;
  if (age < -MINUTE || age > SESSION_MAX_AGE_MS) return null;
  return parsed.data;
}

export const hasSessionCookie = (c: Context, https: boolean, tag = ""): boolean =>
  getCookie(c, cookieName(https, tag)) !== undefined;

export function writeSession(c: Context, sealers: SessionSealers, https: boolean, session: Session, tag = ""): void {
  setCookie(c, cookieName(https, tag), sealers.for(https).seal(session), {
    httpOnly: true,
    secure: https,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_MAX_AGE_MS / 1000,
  });
}

export function clearSession(c: Context, https: boolean, tag = ""): void {
  deleteCookie(c, cookieName(https, tag), { httpOnly: true, secure: https, sameSite: "Lax", path: "/" });
}

/** `refused`: Jellyfin knows the token, but the account may do nothing right now (`JellyfinClient.me`). */
export type CheckResult =
  | { status: "ok"; user: JellyfinUser }
  | { status: "revoked" }
  | { status: "refused" }
  | { status: "unknown" };

/**
 * Remembers tokens that ended (logout, a 401 from Jellyfin), so a copy of an old cookie stops working at once, also
 * for the `/jf/` paths Jellyfin itself does not check. Concurrent checks of one token share one call.
 */
export class TokenChecker {
  readonly #jellyfin: JellyfinClient;
  readonly #logger: Logger;
  readonly #revoked = new Map<string, number>();
  /** tokens whose last answer was "not now": that holds while Jellyfin gives no other */
  readonly #refused = new Set<string>();
  readonly #inflight = new Map<string, Promise<CheckResult>>();
  readonly #max: number;

  constructor(jellyfin: JellyfinClient, logger: Logger, max = 5_000) {
    this.#jellyfin = jellyfin;
    this.#logger = logger;
    this.#max = max;
  }

  isRevoked(token: string): boolean {
    return this.#revoked.has(tokenHash(token));
  }

  revoke(token: string, now: number): void {
    const hash = tokenHash(token);
    this.#refused.delete(hash);
    this.#revoked.delete(hash);
    this.#revoked.set(hash, now);
    while (this.#revoked.size > this.#max) {
      const oldest = this.#revoked.keys().next();
      if (oldest.done) break;
      this.#revoked.delete(oldest.value);
    }
  }

  async check(session: Session, ip: string, now: number): Promise<CheckResult> {
    const hash = tokenHash(session.token);
    if (this.#revoked.has(hash)) return { status: "revoked" };
    const running = this.#inflight.get(hash);
    if (running) return running;
    const promise = this.#ask(session, ip, now).finally(() => this.#inflight.delete(hash));
    this.#inflight.set(hash, promise);
    return promise;
  }

  async #ask(session: Session, ip: string, now: number): Promise<CheckResult> {
    const hash = tokenHash(session.token);
    try {
      const result = await this.#jellyfin.me(authOf(session, ip));
      if (!result.ok && !result.ended) {
        this.#logger.info("session.refused", {
          user: session.name,
          upstream: "jellyfin",
          upstreamStatus: result.status,
        });
        this.#refused.add(hash);
        return { status: "refused" };
      }
      if (!result.ok) {
        this.revoke(session.token, now);
        this.#logger.info("session.revoked", {
          user: session.name,
          upstream: "jellyfin",
          upstreamStatus: result.status,
        });
        return { status: "revoked" };
      }
      if (result.user.id !== session.userId) {
        // Not this user's token any more (it can't happen in Jellyfin, but a mix-up must not change who is signed in).
        this.revoke(session.token, now);
        return { status: "revoked" };
      }
      this.#refused.delete(hash);
      return { status: "ok", user: result.user };
    } catch (err) {
      this.#logger.warn("session.check-failed", {
        user: session.name,
        upstream: "jellyfin",
        reason: err instanceof UpstreamError ? err.kind : "error",
        ...(err instanceof UpstreamError && err.status !== undefined ? { upstreamStatus: err.status } : {}),
      });
      return { status: this.#refused.has(hash) ? "refused" : "unknown" };
    }
  }
}
