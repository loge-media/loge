// JSON lines on stdout with a fixed field list. Arbitrary objects can't be logged, so the tokens inside them can't be
// either. Every string is scrubbed (token parameters, MediaBrowser Token values, JWTs, resolve links) and the
// configured secrets are replaced by exact value as well.

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogFields {
  /** a route template such as `/api/auth/login`, never a URL with a query string */
  route?: string;
  method?: string;
  status?: number;
  ms?: number;
  /** Jellyfin user name */
  user?: string;
  /** client address as worked out from the socket and trusted proxies */
  ip?: string;
  upstream?: string;
  upstreamStatus?: number;
  playMethod?: string;
  transcodeReasons?: string[];
  /** a short machine-readable reason, e.g. `timeout` */
  reason?: string;
  /** free text, scrubbed and capped */
  detail?: string;
  count?: number;
  port?: number;
}

const FIELDS = [
  "route",
  "method",
  "status",
  "ms",
  "user",
  "ip",
  "upstream",
  "upstreamStatus",
  "playMethod",
  "transcodeReasons",
  "reason",
  "detail",
  "count",
  "port",
] as const satisfies readonly (keyof LogFields)[];

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_STRING = 1000;

const SCRUB: Array<[RegExp, string]> = [
  [/\b(api_?key|x-emby-token|x-mediabrowser-token|access_?token|token)=[^&\s"'<>]+/gi, "$1=***"],
  [/\bToken="[^"]*"/gi, 'Token="***"'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer ***"],
  // an app's token, wherever it turns up (app-devices.ts)
  [/\bloge_app_[A-Za-z0-9_-]+/g, "loge_app_***"],
  // a ticket in the address of a film (tickets.ts)
  [/(\/jf\/t\/)[^/\s"'<>]+/gi, "$1***"],
  [/\bX-Api-Key:\s*\S+/gi, "X-Api-Key: ***"],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?/g, "***jwt***"],
  // Debrid resolve links, which a stream's path in Jellyfin can hold.
  [/https?:\/\/[^\s"'<>]*\/resolve\/[^\s"'<>]*/gi, "[stream-url]"],
  // User info in addresses (`https://user:secret@host`).
  [/(https?:\/\/)[^\s/@"'<>]+@/gi, "$1***@"],
];

/** Removes what looks like a credential from free text. Also used on browser reports before they are logged. */
export function scrubSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SCRUB) out = out.replace(pattern, replacement);
  return out;
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** exact values to redact wherever they appear; read on every line, so it can follow the settings */
  secrets?: () => readonly string[];
  sink?: (line: string) => void;
  now?: () => Date;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const min = RANK[options.level ?? "info"];
  const sink = options.sink ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());

  const clean = (value: string): string => {
    let out = value;
    for (const secret of options.secrets?.() ?? []) if (secret.length >= 8) out = out.split(secret).join("***");
    out = scrubSecrets(out);
    return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}…` : out;
  };

  const write = (level: LogLevel, msg: string, fields: LogFields = {}) => {
    if (RANK[level] < min) return;
    const line: Record<string, unknown> = { ts: now().toISOString(), level, msg: clean(msg) };
    for (const key of FIELDS) {
      const value: unknown = fields[key];
      if (typeof value === "string") line[key] = clean(value);
      else if (typeof value === "number" && Number.isFinite(value)) line[key] = value;
      else if (Array.isArray(value)) line[key] = value.filter((v) => typeof v === "string").map(clean);
    }
    sink(JSON.stringify(line));
  };

  return {
    debug: (msg, fields) => write("debug", msg, fields),
    info: (msg, fields) => write("info", msg, fields),
    warn: (msg, fields) => write("warn", msg, fields),
    error: (msg, fields) => write("error", msg, fields),
  };
}

/** A logger that keeps lines in memory, for tests. */
export function memoryLogger(options: Omit<LoggerOptions, "sink"> = {}) {
  const lines: string[] = [];
  const logger = createLogger({ level: "debug", ...options, sink: (line) => lines.push(line) });
  return { logger, lines, entries: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}
