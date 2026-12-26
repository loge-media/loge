// Takes keys, passwords, tokens and debrid links out of text a person may copy or pass on: service logs, run logs and
// what `loge doctor` prints. Two nets: every secret value Loge knows, in whatever encoding, and what looks like one.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Config, loadConfig, redactMountError } from "./config.ts";
import { redact } from "./http.ts";

/** Names that hold credentials, in JSON, headers, query strings and `key: value` lines. */
const NAME =
  "api[_-]?key|passkey|pass[_-]?word|passwd|passphrase|torrent[_-]?pass|token|secret|cookie|credentials?|authorization|" +
  "(?:auth|rss|access|private|encryption)[_-]?key|session[_-]?id|signature|(?<![a-z])(?:pass|passwort|pwd|psk|sid)";
const NAMED = new RegExp(`${NAME}|^(?:key|auth|sig|sid|pin|pw|code|link|ur[il]|user)$`, "i");

/** Credentials in the options of a source (loge.yaml): by their name, or because the value looks like a key. */
function sourceSecrets(x: unknown, name = ""): string[] {
  if (Array.isArray(x)) return x.flatMap((v) => sourceSecrets(v, name));
  if (x && typeof x === "object") return Object.entries(x).flatMap(([k, v]) => sourceSecrets(v, k));
  if (typeof x !== "string") return [];
  return NAMED.test(name) || /^(?=.*\d)(?=.*[a-z])[\w-]{16,}$/i.test(x) ? [x] : [];
}

/** Every secret value Loge can find, longest first, so none of them reaches the output whatever text carries it. */
export function secretValues(dataDir: string, config: Config | undefined): string[] {
  const out = new Set<string>();
  const add = (text: string) => {
    for (const line of text.split(/\r?\n/)) {
      const v = line.trim();
      if (v.length >= 6 && !v.startsWith("-----")) out.add(v);
    }
  };
  const take = (path: string | undefined) => {
    try {
      if (path && statSync(path).size <= 65536) add(readFileSync(path, "utf8"));
    } catch {}
  };
  const dir = join(dataDir, "secrets");
  try {
    for (const f of readdirSync(dir)) take(join(dir, f));
  } catch {}
  take(config?.sources.debrid?.keyFile);
  take(config?.admin.passwordFile);
  if (config?.storage.nas?.type === "smb") take(config.storage.nas.passwordFile);
  if (config?.notify) add(config.notify.url); // often holds a topic or a token
  for (const s of [...(config?.sources.indexers ?? []), ...(config?.sources.streamAddons ?? [])])
    if (typeof s === "object") for (const v of sourceSecrets("fields" in s ? s.fields : s.options)) add(v);
  return [...out].sort((a, b) => b.length - a.length);
}

// ------------------------------------------------------------------ a value over several lines

/** What stands before a line's own text: Docker's timestamp, or the seconds of a run log. */
const STAMP = "(?:\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z |\\[ *\\d+s\\] )";
const BREAK = `[ \\t]*\\\\?\\r?\\n${STAMP}?[ \\t]*`;
/** The rest of a value that was wrapped: the next line is one word that looks like a part of an address or a key. */
const WRAPPED = `(?:${BREAK}(?=[^\\s]*[/=&%\\d])[^\\s"'<>]{4,}(?=["']?[ \\t]*(?:\\r?\\n|$)))*`;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
const hex = (n: number, len: number) => n.toString(16).padStart(len, "0");

/** One sign of a secret as it may be written: as it is, percent-encoded (also twice), or escaped in JSON or HTML. */
function sign(c: string): string {
  const forms = [esc(c), [...Buffer.from(c)].map((b) => `%(?:25)*${hex(b, 2)}`).join("")];
  if (c.length === 1) forms.push(`\\\\u${hex(c.charCodeAt(0), 4)}`);
  if (/["'\\/]/.test(c)) forms.unshift(`\\\\+${esc(c)}`);
  if (c === " ") forms.push("\\+");
  if (c === "&") forms.unshift("&amp;");
  return `(?:${forms.join("|")})`;
}

const compiled = new Map<string, RegExp>();
function valueRe(v: string): RegExp {
  let re = compiled.get(v);
  if (!re) {
    if (compiled.size > 500) compiled.clear();
    re = new RegExp([...v].map(sign).join(`(?:${BREAK}|${STAMP}|(?:\\\\[rn])+)?`), "gi");
    compiled.set(v, re);
  }
  return re;
}

// ------------------------------------------------------------------ what looks like a credential

const QUOTE = `(?:\\\\*["']|%(?:25)*2[27])`;
/** `key=value`, `"key": "value"`, `<Key>value</Key>`, also percent-encoded; the value keeps its quotes. */
const KEYED = new RegExp(
  `((?:${NAME})s?${QUOTE}?(?:[ \\t]|${BREAK})*(?:=>?|:|>|%(?:25)*3[ad])(?:[ \\t]|${BREAK})*)` +
    `(?!(?:null|true|false|undefined)\\b)` +
    `(?:(\\\\+["'])[\\s\\S]{0,4000}?\\2|(["'])(?:\\\\[\\s\\S]|(?!\\3)[^\\\\])*(?:\\3|$)|\\[[^\\]]*\\]|` +
    `(?:(?:bearer|basic|digest|token)[ \\t]+)?[^\\s"'&,;<>]+${WRAPPED})`,
  "gi",
);
const keyed = (text: string) =>
  text.replace(
    KEYED,
    (_, name: string, escaped = "", quote = "") => `${name}${escaped || quote}***${escaped || quote}`,
  );

/** On a command line: `--password value`. */
const OPTION = new RegExp(`(--(?:[\\w-]*-)?(?:${NAME})[= ]+["']?)[^\\s"']+`, "gi");

/** The secrets Loge knows, and `key=value` pairs. Addresses and names stay (see scrubLog for text from outside). */
export function scrub(text: string, secrets: string[]): string {
  let t = text;
  for (const v of secrets) t = t.replace(valueRe(v), "***");
  return keyed(redactMountError(redact(t)));
}

const PRIVATE_HOST =
  /^(?:[^.]+|10\.[\d.]+|127\.[\d.]+|192\.168\.[\d.]+|169\.254\.[\d.]+|172\.(?:1[6-9]|2\d|3[01])\.[\d.]+|\[.*\])$/;
/** A part of a path that is a key or a link's code rather than a word. */
const TOKEN_PART = /(?<=\/)(?:(?=[^/]*\d)[\w%~=+-]{20,}|(?=[A-Z]*\d)(?=\d*[A-Z])[A-Z\d]{10,})(?=[/?#\s"'),]|$)/g;
const LINK = new RegExp(`(?:https?|stremio|wss?|ftp):(?:\\\\?/){2}[^\\s"'<>\`]+${WRAPPED}`, "gi");
const ENCODED_LINK = new RegExp(`https?%(?:25)*3a(?:%(?:25)*2f){2}[^\\s"'&<>]+${WRAPPED}`, "gi");
const DEBRID_HOST = new RegExp(
  `(?<![\\w.-])((?:[\\w-]+\\.)*(?:[\\w-]*debrid[\\w-]*|torbox|tb-cdn|premiumize|energycdn|offcloud)\\.[a-z]+)/[^\\s"'<>]+${WRAPPED}`,
  "gi",
);

/** The same without a scheme: `//host/…`, and any host with a film's file behind it. */
const BARE_LINK =
  /(?<![\w./:-])((?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?)\/(?:(?<=\/\/[^/]+\/)[^\s"'<>]+|[^\s"'<>]*\.(?:mkv|mp4|m4v|avi|webm|ts|m2ts|m3u8|mpd)\b[^\s"'<>]*)/gi;

/**
 * An address in a log. In the home network the path says what was asked for and stays, without the keys in it. Of any
 * other one only the host stays: a debrid link needs no key, whoever has the address has the file, and nothing in it
 * tells such a link from another.
 */
function link(all: string): string {
  const end = /[),.;:\]}]*$/.exec(all)?.[0] ?? "";
  const m = /^(\w+:)\/\/(?:[^/?#]*@)?(\[[^\]]*\]|[^/?#:]+)(:\d+)?([^?]*)(?:\?(.*))?$/s.exec(
    all.slice(0, all.length - end.length).replaceAll("\\/", "/"),
  );
  if (!m) return `***${end}`;
  const [, scheme, host = "", port = "", path = "", query] = m;
  const base = `${scheme}//${host}${port}`;
  if (!PRIVATE_HOST.test(host)) return `${base}${path.length > 1 || query ? "/***" : path}${end}`;
  const params = query?.split("&").map((p) => {
    const [name = "", value = ""] = p.split(/=(.*)/s);
    const plain = value.length <= 40 && !/%|:|\/|^(?=.*\d)(?=.*[a-z])[\w-]{16,}$/i.test(value) && !NAMED.test(name);
    return plain ? p : `${name}=***`;
  });
  return `${base}${path.replace(TOKEN_PART, "***")}${params ? `?${params.join("&")}` : ""}${end}`;
}

/**
 * A log for people to read, copy and send. The services write what they like into it, so beyond `scrub` everything goes
 * that looks like a key, a login or a link that opens without one.
 */
export function scrubLog(text: string, secrets: string[]): string {
  const plain = text
    // biome-ignore lint/suspicious/noControlCharactersInRegex: colours, which may stand between a name and its value
    .replace(/\x1b\[[\d;]*[A-Za-z]/g, "")
    // Docker cuts a line after 16 KB and puts its timestamp in the middle of the word
    .replace(/(?<=[^\s[])\d{4}-\d\d-\d\dT[\d:]{8}\.\d{9}Z /g, "");
  return (
    scrub(
      plain
        .replace(/magnet:\?[^\s"'<>]+/gi, "magnet:***")
        .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "***")
        // a whole header: a cookie has several values, Jellyfin's Authorization a list
        .replace(/((?:^|[^\w-])(?:set-)?cookie: *|[^\w-]authorization: *)[^\n"']+/gim, "$1***")
        .replace(ENCODED_LINK, "https://***"),
      secrets,
    )
      .replace(LINK, link)
      .replace(DEBRID_HOST, "$1/***")
      .replace(BARE_LINK, "$1/***")
      .replace(OPTION, "$1***")
      // the short names that mean a credential in an address without a host
      .replace(/([?&](?:key|auth|sig|sid|pin|pw|code|link|ur[il])=)[^&\s"'<>]+/gi, "$1***")
      .replace(/(\/\/)[^\s/@"']+@/g, "$1***@")
      // the add-ons' addresses hold the whole login, or lead straight to the file
      .replace(/(\/(?:stremio|playback|debrid)\/)[^\s"'<>]+/gi, "$1***")
      .replace(TOKEN_PART, "***")
      .replace(/\b(bearer|basic) +[\w+/=.~-]{8,}/gi, "$1 ***")
      .replace(/\beyJ[\w-]{8,}(?:\.[\w-]+)*/g, "***")
      .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, "***")
      .replace(/(?<![\w-])(?<!sha256:)(?=[a-z_-]*\d)(?=[\d_-]*[a-z])\w{32,}(?![\w-])/gi, "***")
      .replace(/(?<![\w+/])[\w+/-]{24,}={1,2}(?![\w=])/g, "***")
  );
}

/** How long a list of secrets is used without looking again; a file that changed in secrets/ counts at once. */
const FRESH_MS = 30_000;

/** `scrubLog` with the secrets of this install. The list is kept for a moment: a followed log asks every 3 seconds. */
export function logCleaner(dataDir: string): (text: string) => string {
  let known: { at: number; changed: number; values: string[] } | undefined;
  return (text) => {
    const changed = statSync(join(dataDir, "secrets"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (!known || known.changed !== changed || Math.abs(Date.now() - known.at) > FRESH_MS) {
      let config: Config | undefined;
      try {
        config = loadConfig(join(dataDir, "loge.yaml"));
      } catch {} // missing or broken: the files in secrets/ are known all the same
      known = { at: Date.now(), changed, values: secretValues(dataDir, config) };
    }
    return scrubLog(text, known.values);
  };
}
