// Error bodies, JSON input and upstream fetches shared by the player's routes. Every error answer is the one shape in
// contracts.ts (`{ error, detail?, retryAfter?, upstream? }`); `detail` names fields or reasons, never values.
import type { Context } from "hono";
import type { z } from "zod";
import { type ApiError, ERROR_STATUS, type ErrorCode } from "./contracts.ts";

export type Upstream = "jellyfin" | "seerr" | "tmdb";
export type UpstreamFailure = "unreachable" | "timeout" | "status" | "invalid";

/** An upstream that didn't answer usefully. The message carries no address, so it is safe for logs. */
export class UpstreamError extends Error {
  readonly upstream: Upstream;
  readonly kind: UpstreamFailure;
  readonly status: number | undefined;

  constructor(upstream: Upstream, kind: UpstreamFailure, status?: number) {
    super(status === undefined ? `${upstream}: ${kind}` : `${upstream}: ${kind} ${status}`);
    this.name = "UpstreamError";
    this.upstream = upstream;
    this.kind = kind;
    this.status = status;
  }
}

export type Fetch = typeof fetch;

/** `fetch` with a timeout, no redirects, and failures as UpstreamErrors without the address in the message. */
export async function upstreamFetch(
  doFetch: Fetch,
  upstream: Upstream,
  url: string,
  init: RequestInit & { timeoutMs: number },
): Promise<Response> {
  const { timeoutMs, signal, ...rest } = init;
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    return await doFetch(url, {
      ...rest,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "manual",
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    throw new UpstreamError(upstream, name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable");
  }
}

export function apiError(code: ErrorCode, extra: Omit<ApiError, "error"> = {}): ApiError {
  return { error: code, ...extra };
}

/** The common error body, with `Retry-After` when there is one. */
export function fail(c: Context, code: ErrorCode, extra: Omit<ApiError, "error"> = {}): Response {
  if (extra.retryAfter !== undefined) c.header("Retry-After", String(extra.retryAfter));
  return c.json(apiError(code, extra), ERROR_STATUS[code]);
}

/** An upstream failure as the answer to the browser: 504 for a timeout, 503 when unreachable, else 502. */
export function upstreamFail(c: Context, err: UpstreamError): Response {
  const code: ErrorCode =
    err.kind === "timeout" ? "upstream-timeout" : err.kind === "unreachable" ? "unavailable" : "upstream-error";
  return fail(c, code, {
    ...(err.upstream === "tmdb" ? {} : { upstream: err.upstream }),
    detail: err.status !== undefined ? String(err.status) : err.kind,
  });
}

export type Parsed<T> = { ok: true; data: T } | { ok: false; res: Response };

/** Reads a JSON body and parses it. An empty body counts as `{}`, which keeps logout simple for keepalive fetches. */
export async function readJson<S extends z.ZodType>(c: Context, schema: S): Promise<Parsed<z.output<S>>> {
  let body: unknown;
  try {
    const text = await c.req.text();
    body = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    return { ok: false, res: fail(c, "bad-request", { detail: "json" }) };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "body"))].slice(0, 5);
    return { ok: false, res: fail(c, "bad-request", { detail: fields.join(", ") }) };
  }
  return { ok: true, data: parsed.data };
}

/** A query value for upstream calls; `undefined` is left out. */
export type Query = Record<string, string | number | boolean | undefined>;

export function queryString(query: Query): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined) qs.set(k, String(v));
  const s = qs.toString();
  return s ? `?${s}` : "";
}

/** A base URL without its trailing slash, so `${base}/path` never has two. */
export const trimBase = (url: string): string => url.replace(/\/+$/, "");
