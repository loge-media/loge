// Small JSON-over-HTTP helper for the wiring steps.

export class HttpError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string, message: string) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export interface Req {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** raw body (form data etc.); `body` is JSON-encoded otherwise */
  raw?: string;
  timeoutMs?: number;
}

export async function http(url: string, r: Req = {}): Promise<{ status: number; text: string; headers: Headers }> {
  const headers: Record<string, string> = { Accept: "application/json", ...r.headers };
  let body: string | undefined;
  if (r.raw !== undefined) body = r.raw;
  else if (r.body !== undefined) {
    body = JSON.stringify(r.body);
    headers["Content-Type"] ??= "application/json";
  }
  const res = await fetch(url, {
    method: r.method ?? (body === undefined ? "GET" : "POST"),
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(r.timeoutMs ?? 60_000),
  });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

/** JSON request that throws on a non-2xx answer. */
export async function json<T = unknown>(url: string, r: Req = {}): Promise<T> {
  const res = await http(url, r);
  if (res.status < 200 || res.status >= 300) {
    throw new HttpError(
      res.status,
      res.text,
      `${r.method ?? (r.body === undefined ? "GET" : "POST")} ${redact(new URL(url).pathname)} → ${res.status} ${errorText(res.text)}`,
    );
  }
  if (!res.text) return undefined as T;
  try {
    return JSON.parse(res.text) as T;
  } catch {
    return res.text as T;
  }
}

/** Drop query-string secrets (api keys) from URLs before they reach logs; in a sentence only the value goes. */
export const redact = (url: string) => url.replace(/([?&](api_?key|apikey|token)=)[^&\s]+/gi, "$1***");

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Thrown from inside an `until()` poll to end the wait at once instead of retrying. */
export class StopWaiting extends Error {}

/** Poll `fn` until it returns a truthy value or the deadline passes. A `StopWaiting` error ends the wait early. */
export async function until<T>(
  what: string,
  fn: () => Promise<T | undefined | false>,
  timeoutMs: number,
  everyMs = 2000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      if (e instanceof StopWaiting) throw e;
      last = e;
    }
    await sleep(everyMs);
  }
  throw new Error(`timeout waiting for ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
}

/** The useful part of an error body (AIOStreams, *arr validation lists, Jellyfin/Seerr messages). */
export function errorText(text: string): string {
  try {
    const j = JSON.parse(text) as unknown;
    const pick = (x: unknown): string | undefined => {
      if (!x || typeof x !== "object") return typeof x === "string" ? x : undefined;
      if (Array.isArray(x)) return x.map(pick).filter(Boolean).join("; ");
      const o = x as Record<string, unknown>;
      return pick(o.errorMessage) ?? pick(o.message) ?? pick(o.error) ?? pick(o.title) ?? pick(o.detail);
    };
    const m = pick(j);
    if (m) return m.slice(0, 400);
  } catch {}
  return text.slice(0, 300);
}
