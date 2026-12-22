// Browser errors go to `POST /api/client-log`: scrubbed, batched and capped, so a render loop can't flood the log.
import "./zod-csp.ts";
import type { z } from "zod";
import type { ClientLogEntrySchema } from "../../../src/player/contracts.ts";

type Entry = z.infer<typeof ClientLogEntrySchema>;
type Level = Entry["level"];

const FLUSH_DELAY_MS = 2_000;
const MAX_PER_MINUTE = 20;
const MAX_BATCH = 20;
const DEDUPE_MS = 10_000;

const queue: Entry[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let recent: number[] = [];
const lastSeen = new Map<string, number>();
let resolveRoute: () => string | undefined = () => undefined;

/** The route template (`/item/$id`) is logged instead of the address, which could carry ids or a query string. */
export function setRouteResolver(fn: () => string | undefined): void {
  resolveRoute = fn;
}

/** Tokens, cookies and query strings never leave the browser in a log line. */
export function scrub(text: string): string {
  return text
    .replace(/([?&](?:api_?key|token|code|x-emby-token)=)[^&\s"']+/gi, "$1…")
    .replace(/\b(Token|Bearer)[=\s]+[^\s,"']+/g, "$1 …")
    .replace(/#code=[^\s"']+/g, "#code=…");
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function logClientError(level: Level, message: string, detail?: string): void {
  const now = Date.now();
  const key = `${level}|${message}|${detail ?? ""}`;
  const seen = lastSeen.get(key);
  if (seen !== undefined && now - seen < DEDUPE_MS) return;
  lastSeen.set(key, now);
  recent = recent.filter((t) => now - t < 60_000);
  if (recent.length >= MAX_PER_MINUTE) return;
  recent.push(now);

  const text = detail ? `${message} – ${detail}` : message;
  const entry: Entry = { level, message: clip(scrub(text), 2000), at: new Date(now).toISOString() };
  const where = resolveRoute();
  if (where) entry.where = clip(where, 200);
  queue.push(entry);
  timer ??= setTimeout(flushClientLog, FLUSH_DELAY_MS);
}

export function flushClientLog(): void {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  while (queue.length > 0) {
    const entries = queue.splice(0, MAX_BATCH);
    // keepalive lets the last batch survive a page unload.
    void fetch("/api/client-log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries }),
      credentials: "same-origin",
      keepalive: true,
    }).catch(() => {
      // Logging must never throw or log about itself.
    });
  }
}

export function stackOf(err: unknown): string | undefined {
  return err instanceof Error && err.stack ? err.stack : undefined;
}

export function installGlobalErrorLogging(target: Window = window): void {
  target.addEventListener("error", (event: ErrorEvent) => {
    logClientError("error", event.message || "unknown error", stackOf(event.error));
  });
  target.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
    const reason: unknown = event.reason;
    logClientError("error", reason instanceof Error ? reason.message : String(reason), stackOf(reason));
  });
  target.addEventListener("pagehide", () => flushClientLog());
}
