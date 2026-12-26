// Does the debrid service accept the key? Asked the service itself (its account endpoint), so a typo shows up in the
// panel and in Apply, not as a "fatal player error" in Jellyfin. Services without a known endpoint are not checked.
import type { Config } from "./config.ts";
import type { Ctx, Outcome } from "./ctx.ts";
import { ok, WARNING } from "./ctx.ts";
import { DEBRID_SERVICES } from "./debridServices.ts";

export interface DebridCheck {
  /** null: Loge cannot check this service */
  ok: boolean | null;
  detail: string;
  /** end of the premium period (unix seconds), when the service tells */
  until?: number;
}

/** `premium`: the service's own flag; null when its answer does not say (then only `until` counts, as before). */
type Ask = (key: string) => Promise<{ valid: boolean; until?: number | null; premium?: boolean | null; why?: string }>;

/**
 * The service's answer about the key. Throws when it says nothing about it (the service is down, too many requests, a
 * proxy's HTML page): the key counts as not checked then, not as rejected.
 */
const get = async (url: string, headers: Record<string, string> = {}) => {
  const r = await fetch(url, { headers: { "user-agent": "loge", ...headers }, signal: AbortSignal.timeout(15_000) });
  const text = await r.text();
  if (r.status === 429) throw new Error("too many requests");
  if (r.status === 408 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {}
  if (typeof body !== "object" || body === null) throw new Error(`no usable answer, HTTP ${r.status}`);
  return { status: r.status, body: body as Record<string, unknown> };
};
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const msg = (b: Record<string, unknown>) => {
  const err = b.error && typeof b.error === "object" ? (b.error as { message?: unknown }).message : b.error;
  return String(b.message ?? err ?? b.detail ?? (b.value as string | undefined) ?? "");
};
/** The premium flag from a field of the answer: null when the service left the field out. */
const known = <T>(v: T | null | undefined, premium: (v: T) => boolean) =>
  v === undefined || v === null ? null : premium(v);

/** The account endpoints of the services rdt-client and most add-ons work with. Times are unix seconds. */
const ASK: Record<string, Ask> = {
  premiumize: async (key) => {
    const { body } = await get(`https://www.premiumize.me/api/account/info?apikey=${encodeURIComponent(key)}`);
    return body.status === "success"
      ? {
          valid: true,
          until: Number(body.premium_until) || null,
          // free accounts answer premium_until: false (or 0)
          premium: known(body.premium_until, (u) => Number(u) > 0),
        }
      : { valid: false, why: msg(body) };
  },
  realdebrid: async (key) => {
    const { status, body } = await get("https://api.real-debrid.com/rest/1.0/user", bearer(key));
    return status === 200
      ? {
          valid: true,
          until: body.expiration ? Date.parse(String(body.expiration)) / 1000 : null,
          premium: known(body.type, (t) => t === "premium"),
        }
      : { valid: false, why: msg(body) || `HTTP ${status}` };
  },
  alldebrid: async (key) => {
    const { body } = await get("https://api.alldebrid.com/v4/user?agent=loge", bearer(key));
    const user = (body.data as { user?: { premiumUntil?: number; isPremium?: boolean } } | undefined)?.user;
    return body.status === "success" && user
      ? { valid: true, until: user.premiumUntil || null, premium: known(user.isPremium, (p) => p) }
      : { valid: false, why: (body.error as { message?: string } | undefined)?.message ?? msg(body) };
  },
  torbox: async (key) => {
    const { status, body } = await get("https://api.torbox.app/v1/api/user/me", bearer(key));
    // plan: 0 free, 1 essential, 2 pro, 3 standard
    const data = body.data as { premium_expires_at?: string; plan?: number } | undefined;
    return status === 200 && body.success
      ? {
          valid: true,
          until: data?.premium_expires_at ? Date.parse(data.premium_expires_at) / 1000 : null,
          premium: known(data?.plan, (p) => p > 0),
        }
      : { valid: false, why: msg(body) || `HTTP ${status}` };
  },
  debridlink: async (key) => {
    const { body } = await get("https://debrid-link.com/api/v2/account/infos", bearer(key));
    // premiumLeft: seconds of premium left; accountType 0 is a free account. Either one saying premium is enough
    // (an account without an end date may report no seconds left); wrongly refusing a paid account is the worse mistake.
    const v = body.value as { premiumLeft?: number; accountType?: number } | undefined;
    const left = known(v?.premiumLeft, (s) => s > 0);
    const type = known(v?.accountType, (t) => t > 0);
    return body.success
      ? {
          valid: true,
          until: left ? Date.now() / 1000 + (v?.premiumLeft ?? 0) : null,
          premium: left || type ? true : (left ?? type),
        }
      : { valid: false, why: msg(body) };
  },
};

export const canCheck = (provider: string) => provider in ASK;
const NAMES: Record<string, string> = Object.fromEntries(DEBRID_SERVICES.map((s) => [s.id, s.name]));

const day = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 10);

export async function checkDebrid(provider: string, name: string, key: string | undefined): Promise<DebridCheck> {
  if (!key) return { ok: false, detail: "no API key yet" };
  const ask = ASK[provider];
  if (!ask) return { ok: null, detail: `Loge cannot check ${name} keys; it is used as entered` };
  try {
    const r = await ask(key.trim());
    if (!r.valid)
      return {
        ok: false,
        detail: `${name} does not accept this key${r.why ? ` ("${r.why.replace(/\.$/, "")}")` : ""}. Copy it again from your ${name} account.`,
      };
    const now = Date.now() / 1000;
    if (r.until && r.until < now)
      return { ok: false, until: r.until, detail: `${name} accepts the key, but premium ended on ${day(r.until)}.` };
    if (r.premium === false)
      return {
        ok: false,
        detail: `${name} accepts the key, but the account has no premium. Streams and downloads need a premium account.`,
      };
    if (!r.until) return { ok: true, detail: `${name} accepts the key` };
    return { ok: true, until: r.until, detail: `premium until ${day(r.until)}` };
  } catch (e) {
    return { ok: null, detail: `${name} did not answer (${(e as Error).message}); the key was not checked` };
  }
}

/** Apply step: a key the service rejects fails here, with the reason, instead of at playback. */
export async function debridStep(ctx: Ctx): Promise<Outcome> {
  const d = ctx.config.sources.debrid as Config["sources"]["debrid"];
  if (!d) return ok("none");
  const r = await checkDebrid(d.provider, NAMES[d.provider] ?? d.provider, ctx.secrets.debridKey());
  if (r.ok === false) throw new Error(r.detail);
  return ok(r.detail);
}

/** What the daily job reports: red when the key or premium is gone, a warning in the detail a week before it ends. */
export function debridJobResult(
  r: DebridCheck,
  now = Date.now(),
): { status: "ok" | "failed" | "skipped"; detail: string } {
  if (r.ok === false) return { status: "failed", detail: r.detail };
  if (r.ok === null) return { status: "skipped", detail: r.detail };
  if (r.until) {
    const days = Math.ceil((r.until * 1000 - now) / 86_400_000);
    if (days <= 7)
      return {
        status: "ok",
        detail: `${WARNING}Premium ends in ${days} day${days === 1 ? "" : "s"} (${day(r.until)}); renew it to keep streaming`,
      };
  }
  return { status: "ok", detail: r.detail };
}

/** Daily job: notices a revoked key or ended premium long after the last Apply, before streams stop in Jellyfin. */
export async function debridJob(ctx: Ctx): Promise<Outcome> {
  const d = ctx.config.sources.debrid as Config["sources"]["debrid"];
  if (!d) return { status: "skipped", detail: "no debrid account" };
  const r = debridJobResult(await checkDebrid(d.provider, NAMES[d.provider] ?? d.provider, ctx.secrets.debridKey()));
  if (r.status === "failed") throw new Error(r.detail);
  return { status: r.status, detail: r.detail };
}
