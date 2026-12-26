// What Loge Desktop reads of a release's manifest (loge-release.json, scripts/release/manifest.ts), and only once its
// signature is checked: version, channel, and for each system the package with its size and hash.
import { SignatureError, verifySignature } from "./minisign.ts";

export type Channel = "stable" | "beta";
export type Target = "linux-x64" | "macos-arm64" | "windows-x64";

/** The bundle's app/update.json (scripts/desktop/update.json): where releases are, and whose signature counts. */
export interface Source {
  /** "…/releases": below it `latest/download/<file>` and `download/<tag>/<file>`, as on GitHub */
  releases: string;
  /** GitHub's list of releases, pre-releases included; asked for on the beta channel only */
  list: string;
  /** minisign's public keys; none: this build cannot check a release, so it takes none */
  keys: string[];
}

export interface Release {
  version: string;
  channel: Channel;
  tag: string;
  created: string;
  /** what changed, Markdown */
  changes: string;
  page: string;
}
export interface Package {
  file: string;
  url: string;
  size: number;
  sha256: string;
}

export const MANIFEST = "loge-release.json";
export const SIGNATURE = `${MANIFEST}.minisig`;
/** More than four times today's largest package. */
const PACKAGE_MAX = 4e9;

export const target = (platform = process.platform, arch = process.arch): Target | undefined => {
  const t = `${platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform}-${arch}`;
  return t === "linux-x64" || t === "macos-arm64" || t === "windows-x64" ? t : undefined;
};

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*))?$/;
export const isVersion = (v: string) => VERSION.test(v);
export const channelOf = (v: string): Channel => (v.includes("-") ? "beta" : "stable");

/** Two numbers of any length, as text: no rounding beyond 2^53, and "01" is 1. */
const byNumber = (m: string, n: string) => {
  const [x, y] = [m.replace(/^0+(?=\d)/, ""), n.replace(/^0+(?=\d)/, "")];
  return x.length - y.length || (x < y ? -1 : x > y ? 1 : 0);
};

/** Semantic versioning's order: 1.0.0-beta.2 < 1.0.0-beta.10 < 1.0.0. */
export function compare(a: string, b: string): number {
  const [x, y] = [VERSION.exec(a), VERSION.exec(b)];
  if (!x || !y) throw new Error(`not a version: ${x ? b : a}`);
  for (const i of [1, 2, 3]) {
    const d = byNumber(x[i] as string, y[i] as string);
    if (d) return d;
  }
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  const [p, q] = [x[4].split("."), y[4].split(".")];
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    const [m, n] = [p[i], q[i]];
    if (m === undefined || n === undefined) return m === undefined ? -1 : 1;
    if (m === n) continue;
    const [k, l] = [/^\d+$/.test(m), /^\d+$/.test(n)];
    if (k && l) {
      const d = byNumber(m, n);
      if (d) return d;
      continue;
    }
    if (k !== l) return k ? -1 : 1;
    return m < n ? -1 : 1;
  }
  return 0;
}

/** Only https, or this computer itself for a test. */
export function safeUrl(text: string): URL {
  const u = new URL(text);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && u.hostname === "127.0.0.1"))
    throw new Error(`not an https address: ${text}`);
  return u;
}

export interface Signed {
  release: Release;
  package(target: Target): Package | undefined;
}

/** The manifest, or an error: unsigned, signed by somebody else, changed since, a dry run, or nothing this Loge reads. */
export function readRelease(bytes: Buffer, signature: string, keys: readonly string[]): Signed {
  verifySignature(bytes, signature, keys);
  const m = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
  const text = (v: unknown, what: string, ok: (s: string) => boolean = () => true): string => {
    if (typeof v !== "string" || !ok(v)) throw new SignatureError(`the signed release says nothing usable for ${what}`);
    return v;
  };
  if (m.schema !== 1 || m.name !== "Loge") throw new SignatureError("the signed file is not a release of Loge");
  if (m.dryRun !== false) throw new SignatureError("the signed release is a dry run");
  const version = text(m.version, "version", isVersion);
  const channel = channelOf(version);
  if (m.channel !== channel) throw new SignatureError(`${version} is not of the channel ${String(m.channel)}`);
  const release: Release = {
    version,
    channel,
    tag: text(m.tag, "tag", (t) => t === `v${version}`),
    created: text(m.created, "created", (d) => !Number.isNaN(Date.parse(d))),
    changes: typeof m.changes === "string" ? m.changes : "",
    page: text((m.links as { release?: unknown } | undefined)?.release, "links", (u) => /^https?:\/\//.test(u)),
  };
  const packages = Array.isArray(m.packages) ? (m.packages as Record<string, unknown>[]) : [];
  return {
    release,
    package: (t) => {
      const p = packages.find((x) => x.edition === "desktop" && x.target === t);
      if (!p) return undefined;
      return {
        file: text(p.file, "file", (f) => /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(f)),
        url: safeUrl(text(p.url, "url")).href,
        size: Number(text(String(p.size), "size", (s) => /^\d+$/.test(s) && Number(s) > 0 && Number(s) <= PACKAGE_MAX)),
        sha256: text(p.sha256, "sha256", (h) => /^[0-9a-f]{64}$/.test(h)),
      };
    },
  };
}
