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
  /** stop with a `TooLargeError` once the body is longer than this, without reading the rest */
  maxBytes?: number;
}

/** The answer is longer than the caller's `maxBytes`. */
export class TooLargeError extends Error {}

/** The body as text, read as a stream so that at most `max` bytes are ever held. */
async function limited(res: Response, max: number): Promise<string> {
  const tooLarge = () =>
    new TooLargeError(`the file is larger than ${max >= 1_000_000 ? `${max / 1_000_000} MB` : `${max} bytes`}`);
  if (Number(res.headers.get("content-length")) > max) {
    await res.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  // leaving the loop early cancels the stream, which closes the connection
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > max) throw tooLarge();
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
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
  const text = r.maxBytes === undefined ? await res.text() : await limited(res, r.maxBytes);
  return { status: res.status, text, headers: res.headers };
}

/**
 * Whether an answer is a web page. The type alone does not say so: some services send an empty body or a plain "OK" as
 * `text/html`, so there the body must contain a tag as well (and not be JSON).
 */
export function isHtml(text: string, type: string | null): boolean {
  const body = text.trimStart();
  if (/^<(!doctype|html)\b/i.test(body)) return true;
  if (!/^\s*text\/html\b/i.test(type ?? "") || !/<[a-z!]/i.test(body)) return false;
  try {
    JSON.parse(body);
    return false;
  } catch {
    return true;
  }
}

/** JSON request that throws on a non-2xx answer, and on a web page where the API's answer should be. */
export async function json<T = unknown>(url: string, r: Req = {}): Promise<T> {
  const res = await http(url, r);
  const failed = (why: string) =>
    new HttpError(
      res.status,
      res.text,
      `${r.method ?? (r.body === undefined ? "GET" : "POST")} ${redact(new URL(url).pathname)} → ${res.status} ${why}`,
    );
  if (res.status < 200 || res.status >= 300) throw failed(errorText(res.text, res.headers));
  if (isHtml(res.text, res.headers.get("content-type")))
    throw failed("but an HTML page instead of JSON (wrong URL base, or a proxy in front?)");
  if (!res.text) return undefined as T;
  try {
    return JSON.parse(res.text) as T;
  } catch {
    return res.text as T;
  }
}

/** Drop query-string secrets (api keys) from URLs before they reach logs; in a sentence only the value goes. */
export const redact = (url: string) =>
  url.replace(/([?&](?:[\w-]*(?:api[_-]?key|token|password|secret)|passkey)=)[^&\s]+/gi, "$1***");

/**
 * Where a redirect leads, safe to show: no sign-in, no fragment, no value from the query (a sign-in page gets the whole
 * first address, key included, as `returnUrl`), and no part of the path that looks like a key.
 */
function target(location: string): string {
  const [address = "", query] = location
    .trim()
    .replace(/#.*$/s, "")
    .split(/\?(.*)/s);
  const path = address
    .replace(/^([a-z][\w+.-]*:)?\/\/[^/]*@/i, "$1//")
    .replace(/;[^/]*/g, "")
    .replace(/(?<=\/)(?=[^/]*\d)[\w%~=+-]{20,}(?=\/|$)/g, "***");
  const names = query
    ?.split("&")
    .filter(Boolean)
    .map((p) => (p.includes("=") ? `${p.slice(0, p.indexOf("="))}=***` : "***"))
    .join("&");
  return (names ? `${path}?${names}` : path).slice(0, 200);
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  middot: "·",
  bull: "•",
  raquo: "»",
  laquo: "«",
};

const decode = (html: string) =>
  html.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? all;
    const code = dec ? Number(dec) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

/** An error's own words without the secrets of an address in them: sign-in, key, and a key inside an encoded address. */
const clean = (text: string) =>
  redact(text)
    .replace(/\/\/[^\s/@]+@/g, "//")
    .replace(/((?:%3F|%26)[\w-]*(?:key|token|password|secret)%3D)[^&%\s]+/gi, "$1***");

const oneLine = (text: string) => clean(text.replace(/\s+/g, " ").trim());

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

/**
 * The useful part of an error answer: the message in its JSON (AIOStreams, *arr validation lists, Jellyfin/Seerr), where
 * it redirects to, the title of a web page (a proxy's or the service's own), or the text itself.
 */
export function errorText(text: string, headers?: Headers): string {
  try {
    const j = JSON.parse(text) as unknown;
    const pick = (x: unknown): string | undefined => {
      if (!x || typeof x !== "object") return typeof x === "string" ? x : undefined;
      if (Array.isArray(x)) return x.map(pick).filter(Boolean).join("; ");
      const o = x as Record<string, unknown>;
      return pick(o.errorMessage) ?? pick(o.message) ?? pick(o.error) ?? pick(o.title) ?? pick(o.detail);
    };
    const m = pick(j);
    if (m) return clean(m).slice(0, 400);
  } catch {}
  const location = headers?.get("location");
  if (location) return `redirected to ${target(location)}`;
  if (isHtml(text, headers?.get("content-type") ?? null)) {
    const title = oneLine(decode(/<title\b[^>]*>(.*?)<\/title>/is.exec(text)?.[1] ?? ""));
    return title ? `HTML page "${title.slice(0, 120)}"` : "an HTML page";
  }
  return oneLine(text).slice(0, 300);
}
