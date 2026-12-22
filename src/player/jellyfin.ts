// Jellyfin calls with the signed-in user's own token. The only form Jellyfin 12.2 accepts besides `?ApiKey=` is
// `Authorization: MediaBrowser …` with all four client fields; `api_key` and `X-Emby-Token` are refused (spike 3c),
// and a token in the query would end up in logs, so the player always uses the header.
import { z } from "zod";
import { type Fetch, type Query, queryString, trimBase, UpstreamError, upstreamFetch } from "./http.ts";

export const JELLYFIN_CLIENT = "Loge";

export interface Device {
  /** browser family, e.g. "Firefox", shown in Jellyfin's device list */
  device: string;
  deviceId: string;
}

export interface JellyfinUser {
  id: string;
  name: string;
  isAdmin: boolean;
}

export interface Auth extends Device {
  token: string;
  /** the client's address, passed on as `X-Forwarded-For` so Jellyfin still sees remote users as remote */
  ip?: string;
}

const UserSchema = z.object({
  Id: z.string().min(1),
  Name: z.string().min(1),
  Policy: z.object({ IsAdministrator: z.boolean().nullish(), IsDisabled: z.boolean().nullish() }).nullish(),
});
const AuthResultSchema = z.object({ AccessToken: z.string().min(1), User: UserSchema });
const PublicInfoSchema = z.object({ Version: z.string().nullish() });

/** Jellyfin writes ids without dashes in JSON, but accepts and sometimes returns the dashed form. */
export const plainId = (id: string): string => id.replace(/-/g, "").toLowerCase();

const toUser = (u: z.infer<typeof UserSchema>): JellyfinUser => ({
  id: plainId(u.Id),
  name: u.Name,
  isAdmin: u.Policy?.IsAdministrator === true,
});

export type LoginResult = { ok: true; token: string; user: JellyfinUser } | { ok: false };
export type MeResult = { ok: true; user: JellyfinUser } | { ok: false; status: number };

const BROWSERS: Array<[RegExp, string]> = [
  [/Edg(e|A|iOS)?\//, "Edge"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/OPR\/|Opera/, "Opera"],
  [/SamsungBrowser\//, "Samsung Internet"],
  [/Chrome\/|CriOS\//, "Chrome"],
  [/Safari\//, "Safari"],
];

/** The browser family from the User-Agent for Jellyfin's device list, "Browser" when it is not one of the usual. */
export function browserFamily(userAgent: string | undefined): string {
  const ua = userAgent ?? "";
  return BROWSERS.find(([re]) => re.test(ua))?.[1] ?? "Browser";
}

export interface JellyfinOptions {
  /** the current base URL; null while the player has no settings */
  url: () => string | null;
  /** Loge's release, sent as `Version=` */
  release: () => string;
  fetch: Fetch;
  loginTimeoutMs?: number;
  timeoutMs?: number;
}

export class JellyfinClient {
  readonly #o: JellyfinOptions;

  constructor(options: JellyfinOptions) {
    this.#o = options;
  }

  get base(): string | null {
    const url = this.#o.url();
    return url ? trimBase(url) : null;
  }

  /** `MediaBrowser Client="Loge", Device="…", DeviceId="…", Version="…"[, Token="…"]`, values URL-encoded. */
  authorization(device: Device, token?: string): string {
    const parts = [
      `MediaBrowser Client="${encodeURIComponent(JELLYFIN_CLIENT)}"`,
      `Device="${encodeURIComponent(device.device)}"`,
      `DeviceId="${encodeURIComponent(device.deviceId)}"`,
      `Version="${encodeURIComponent(this.#o.release())}"`,
    ];
    if (token !== undefined) parts.push(`Token="${encodeURIComponent(token)}"`);
    return parts.join(", ");
  }

  headers(device: Device, token?: string, ip?: string): Record<string, string> {
    const h: Record<string, string> = { Authorization: this.authorization(device, token), Accept: "application/json" };
    if (ip && ip !== "unknown") h["X-Forwarded-For"] = ip;
    return h;
  }

  async #call(path: string, init: RequestInit & { timeoutMs?: number }): Promise<Response> {
    const base = this.base;
    if (!base) throw new UpstreamError("jellyfin", "unreachable");
    const { timeoutMs, ...rest } = init;
    return upstreamFetch(this.#o.fetch, "jellyfin", `${base}${path}`, {
      ...rest,
      timeoutMs: timeoutMs ?? this.#o.timeoutMs ?? 10_000,
    });
  }

  /** `POST /Users/AuthenticateByName`. Wrong credentials and disabled users are `{ok: false}`, outages throw. */
  async authenticateByName(username: string, password: string, device: Device, ip?: string): Promise<LoginResult> {
    const res = await this.#call("/Users/AuthenticateByName", {
      method: "POST",
      headers: { ...this.headers(device, undefined, ip), "Content-Type": "application/json" },
      body: JSON.stringify({ Username: username, Pw: password }),
      timeoutMs: this.#o.loginTimeoutMs ?? 15_000,
    });
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      return { ok: false };
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new UpstreamError("jellyfin", "status", res.status);
    }
    const parsed = AuthResultSchema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new UpstreamError("jellyfin", "invalid");
    if (parsed.data.User.Policy?.IsDisabled) return { ok: false };
    return { ok: true, token: parsed.data.AccessToken, user: toUser(parsed.data.User) };
  }

  /** `GET /Users/Me`: is this token still valid? 401/403 means revoked; other failures throw. */
  async me(auth: Auth): Promise<MeResult> {
    const res = await this.#call("/Users/Me", { headers: this.headers(auth, auth.token, auth.ip) });
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      return { ok: false, status: res.status };
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new UpstreamError("jellyfin", "status", res.status);
    }
    const parsed = UserSchema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new UpstreamError("jellyfin", "invalid");
    if (parsed.data.Policy?.IsDisabled) return { ok: false, status: 403 };
    return { ok: true, user: toUser(parsed.data) };
  }

  /** `POST /Sessions/Logout`: ends this device's session; the token stops working. */
  async logout(auth: Auth): Promise<number> {
    const res = await this.#call("/Sessions/Logout", {
      method: "POST",
      headers: this.headers(auth, auth.token, auth.ip),
    });
    await res.body?.cancel();
    return res.status;
  }

  /**
   * A JSON call with the user's token. The answer is returned unparsed for the route's own schema; 204 is null.
   * Every non-2xx answer throws `UpstreamError("status")`, so a route can end the session on 401.
   */
  async call(
    method: "GET" | "POST" | "DELETE",
    path: string,
    auth: Auth,
    options: { query?: Query; body?: unknown; timeoutMs?: number } = {},
  ): Promise<unknown> {
    const headers = this.headers(auth, auth.token, auth.ip);
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.#call(`${path}${queryString(options.query ?? {})}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new UpstreamError("jellyfin", "status", res.status);
    }
    if (res.status === 204) return null;
    const text = await res.text();
    if (text === "") return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new UpstreamError("jellyfin", "invalid");
    }
  }

  /** `GET /System/Info/Public`, for the health answer. */
  async publicInfo(timeoutMs = 3_000): Promise<{ version: string | null }> {
    const res = await this.#call("/System/Info/Public", { timeoutMs });
    if (!res.ok) {
      await res.body?.cancel();
      throw new UpstreamError("jellyfin", "status", res.status);
    }
    const parsed = PublicInfoSchema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new UpstreamError("jellyfin", "invalid");
    return { version: parsed.data.Version ?? null };
  }

  /**
   * A media request below `/jf/` (pass-through): the rebuilt path, no redirects. The timeout covers the wait for the
   * headers only; the body of a film streams for hours and ends when the client goes away (`signal`).
   */
  async media(pathAndQuery: string, init: RequestInit & { headerTimeoutMs: number; signal: AbortSignal }) {
    const base = this.base;
    if (!base) throw new UpstreamError("jellyfin", "unreachable");
    const { headerTimeoutMs, signal, ...rest } = init;
    const ctl = new AbortController();
    const abort = () => ctl.abort(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, headerTimeoutMs);
    try {
      return await this.#o.fetch(`${base}${pathAndQuery}`, { ...rest, signal: ctl.signal, redirect: "manual" });
    } catch {
      signal.removeEventListener("abort", abort);
      throw new UpstreamError("jellyfin", timedOut ? "timeout" : "unreachable");
    } finally {
      clearTimeout(timer);
    }
  }
}
