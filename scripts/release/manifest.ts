// What a release of Loge consists of: the packages that were really built and tested, their checksums, a download
// manifest for the website (loge-release.json) and the release notes. scripts/release/release.ts is the command line
// around it, .github/workflows/release.yml the pipeline, docs/release.md the description.
import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { readRelease } from "../../src/desktop/update/release.ts";
import { releaseName, sourceName, TARGETS, type Target } from "../desktop/names.ts";
import { archiveName, type Components, type Fetched, groups, type NpmSources } from "./sources.ts";

export const SCHEMA = 1;
export const MANIFEST = "loge-release.json";
/**
 * minisign's signature of the manifest, and with it of every package's hash: Loge Desktop installs an update only when one
 * of its keys made it (scripts/desktop/update.json). A person makes it for the finished draft (docs/release.md).
 */
export const SIGNATURE = `${MANIFEST}.minisig`;
/** A draft's title until its manifest is signed for updates (release.yml); sign-draft.ts gives it its own name then. */
export const unsignedTitle = (version: string) => `Loge ${version} (not signed for updates: do not publish yet)`;
export const SUMS = "SHA256SUMS";
export const NOTES = "RELEASE_NOTES.md";
export const REPO = "loge-media/loge";
/** The server image. Its package has its own name; the source and the releases stay in REPO. */
export const IMAGE = "ghcr.io/loge-media/loge-server";
export const DEFAULT_BASE = `https://github.com/${REPO}/releases`;
/** Loge's own versions: 1.2.3, or 1.2.3-beta.1 for a pre-release. */
export const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

export type SigningStatus = "signed" | "ad-hoc" | "unsigned";
export interface Signing {
  status: SigningStatus;
  detail: string;
}

/** What a platform job knows about its package; written next to it as meta.json (`release.ts describe`). */
export interface PackageMeta {
  target: Target;
  /** The package's file name in the same folder: releaseName(target, version). */
  file: string;
  version: string;
  packageVersion: string;
  sha256: string;
  signing: Signing;
  /** `desktop:smoke` against this very package (installed or unpacked), or not. */
  smoke: "passed" | "not run";
  /** Where it was built and tested, e.g. "GitHub Actions macos-15". */
  builtOn: string;
  gelato: "bundled" | "left out";
}

interface Platform {
  os: "linux" | "macos" | "windows";
  arch: "x64" | "arm64";
  format: "deb" | "dmg" | "exe";
  label: string;
  requires: string;
  install: string;
  /** What a user sees for each signing status, and what it would take to sign. */
  unsigned: string;
}

export const PLATFORMS: Record<Target, Platform> = {
  "linux-x64": {
    os: "linux",
    arch: "x64",
    format: "deb",
    label: "Linux (x86-64), .deb",
    requires: "Debian 12, Ubuntu 22.04 or newer (glibc 2.34), x86-64; a browser",
    install: "Double-click the .deb, or `sudo apt install ./loge-desktop_<version>_linux-x64.deb`. Menu entry “Loge”.",
    unsigned:
      "The .deb is not signed and comes from no package repository: apt checks nothing but the checksum you check yourself, Loge itself checks the signature of its updates.",
  },
  "macos-arm64": {
    os: "macos",
    arch: "arm64",
    format: "dmg",
    label: "macOS (Apple Silicon), .dmg",
    requires: "macOS 13.5 or newer on Apple Silicon (M1 or newer); not Intel Macs",
    install: "Open the disk image and drag Loge into Applications. It does not run from the disk image.",
    unsigned:
      "Signed ad hoc only, not with a Developer ID, and not notarised: macOS blocks the downloaded app until it is allowed in System Settings → Privacy & Security (“Open Anyway”).",
  },
  "windows-x64": {
    os: "windows",
    arch: "x64",
    format: "exe",
    label: "Windows 10 and 11 (x64), installer",
    requires: "Windows 10 or 11, x64, with the WebView2 runtime (part of Windows 11, and of Windows 10 since 2021)",
    install: "Run the installer: for this user only, no administrator. Start menu entry “Loge”.",
    unsigned:
      "The installer has no code signature: SmartScreen shows “Windows protected your PC” until “More info → Run anyway”.",
  },
};

/** Asked for now and then, and why there is none. Always listed, so that the website can say so. */
export const NOT_BUILT: { id: string; label: string; reason: string }[] = [
  {
    id: "desktop-linux-arm64",
    label: "Linux (ARM64)",
    reason: "Every component exists for it, but nothing is pinned in components.json and the build was never run.",
  },
  {
    id: "desktop-macos-x64",
    label: "macOS (Intel)",
    reason: "Every component exists for it, but nothing is pinned in components.json and no Intel Mac has tested it.",
  },
  {
    id: "desktop-windows-arm64",
    label: "Windows on ARM",
    reason: "No build of its own; the x64 installer would run emulated, untested.",
  },
  {
    id: "server-docker-arm64",
    label: "Server image for ARM64 (linux/arm64)",
    reason: "The image is built for linux/amd64 only.",
  },
];

/**
 * What must be settled before a release is published for others (docs/desktop.md, "Licences"; docs/release.md). The
 * pipeline only ever makes a draft; these stand in its notes until they are done.
 */
export const BLOCKERS: string[] = [];
/** Stands in the notes of a release whose upstream sources were not fetched (a local dry run, docs/release.md). */
export const NO_SOURCES =
  'Source offer: the copyleft programs in the desktop packages need their source next to the packages, and this release does not carry it (scripts/release/sources.ts fetch, docs/release.md "Sources").';

/** The source of a copyleft component of the desktop packages, as the release attaches it (scripts/release/sources.ts). */
export interface UpstreamSource {
  component: string;
  version: string;
  license: string;
  /** the desktop packages that carry it */
  targets: string[];
  file: string;
  url: string;
  size: number;
  sha256: string;
}

export interface DesktopPackage {
  id: `desktop-${Target}`;
  edition: "desktop";
  target: Target;
  os: Platform["os"];
  arch: Platform["arch"];
  format: Platform["format"];
  label: string;
  file: string;
  url: string;
  size: number;
  sha256: string;
  packageVersion: string;
  requires: string;
  install: string;
  signing: Signing;
  smoke: PackageMeta["smoke"];
  builtOn: string;
  gelato: PackageMeta["gelato"];
}
export interface ImagePackage {
  id: "server-docker";
  edition: "server";
  format: "oci-image";
  label: string;
  image: string;
  digest: string;
  /** Pull by digest: the tag could be moved, the digest cannot. */
  pull: string;
  platforms: string[];
  signing: Signing;
}
export interface SourcePackage {
  id: "source";
  edition: "source";
  format: "tar.gz";
  label: string;
  file: string;
  url: string;
  size: number;
  sha256: string;
}
export type Package = DesktopPackage | ImagePackage | SourcePackage;

export interface Manifest {
  schema: number;
  name: "Loge";
  version: string;
  tag: string;
  channel: "stable" | "beta";
  /** A manifest of a dry run names files that were never published: the website must not show it. */
  dryRun: boolean;
  /** GitHub's build provenance is attested for every file (`gh attestation verify`). */
  attested: boolean;
  commit: string;
  created: string;
  /** What changed, Markdown: Loge Desktop shows it before an update. */
  changes: string;
  links: { release: string; manifest: string; latestManifest: string; checksums: string; notes: string };
  packages: Package[];
  /** The sources of the copyleft programs inside the desktop packages, attached to the release. */
  sources: UpstreamSource[];
  unavailable: { id: string; label: string; reason: string }[];
  blockers: string[];
}

export const channelOf = (version: string) => (version.includes("-") ? "beta" : "stable");

export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

function readAt(path: string, at: number, length: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(length);
    const n = readSync(fd, b, 0, length, at);
    return b.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether a Windows program carries an Authenticode signature: the security entry of its data directories. Present is
 * not valid: `signtool verify /pa` or osslsigncode on the file says whether it is.
 */
export function peSignature(path: string): Signing {
  const dos = readAt(path, 0, 64);
  if (dos.length < 64 || dos.toString("latin1", 0, 2) !== "MZ") throw new Error(`${path}: not a Windows program`);
  const at = dos.readUInt32LE(60);
  // signature, file header (20), optional header up to and including its data directories
  const head = readAt(path, at, 4 + 20 + 240);
  if (head.length < 4 + 20 + 2 || head.toString("latin1", 0, 4) !== "PE\0\0") throw new Error(`${path}: no PE header`);
  const opt = 24;
  const magic = head.readUInt16LE(opt);
  if (magic !== 0x10b && magic !== 0x20b) throw new Error(`${path}: optional header ${magic.toString(16)}`);
  // the data directories follow the optional header's fixed part; the fifth (index 4) is the certificate table
  const count = opt + (magic === 0x20b ? 108 : 92);
  const dirs = opt + (magic === 0x20b ? 112 : 96);
  if (head.length < dirs) throw new Error(`${path}: the PE header is cut off`);
  const entries = head.readUInt32LE(count);
  if (entries > 4 && head.length < dirs + 5 * 8) throw new Error(`${path}: the PE header is cut off`);
  const size = entries > 4 ? head.readUInt32LE(dirs + 4 * 8 + 4) : 0;
  return size > 0
    ? { status: "signed", detail: "Authenticode signature present (not verified here)" }
    : { status: "unsigned", detail: "no Authenticode signature" };
}

/** Whether a .deb carries a dpkg-sig signature (an ar member _gpg…). Debian itself signs repositories, not packages. */
export function debSignature(path: string): Signing {
  const size = statSync(path).size;
  if (readAt(path, 0, 8).toString("latin1") !== "!<arch>\n") throw new Error(`${path}: not a .deb`);
  const members: string[] = [];
  for (let at = 8; at + 60 <= size && members.length < 16; ) {
    const h = readAt(path, at, 60).toString("latin1");
    members.push(h.slice(0, 16).trim().replace(/\/$/, ""));
    const n = Number(h.slice(48, 58).trim());
    if (h.length < 60 || h.slice(58, 60) !== "`\n" || !Number.isInteger(n) || n < 0)
      throw new Error(`${path}: broken ar header`);
    at += 60 + n + (n % 2);
  }
  if (members[0] !== "debian-binary") throw new Error(`${path}: not a .deb (${members.join(", ")})`);
  return members.some((m) => m.startsWith("_gpg"))
    ? { status: "signed", detail: "dpkg-sig signature present (not verified here)" }
    : { status: "unsigned", detail: "no package signature, no repository" };
}

/**
 * The status of a Mac app from `codesign -dvv` (its standard error). A Developer ID is named by its team only: the
 * certificate's name is its holder's, and the manifest and the notes are public (decided 2026-12-24).
 */
export function codesignStatus(text: string): Signing {
  if (/Signature=adhoc/.test(text))
    return { status: "ad-hoc", detail: "ad hoc signature, no Developer ID, not notarised" };
  const authority = /^Authority=Developer ID Application: .*$/m.exec(text)?.[0];
  if (authority) {
    const team = /^TeamIdentifier=([A-Z0-9]{10})\s*$/m.exec(text)?.[1] ?? /\(([A-Z0-9]{10})\)\s*$/.exec(authority)?.[1];
    if (!team) throw new Error("codesign names a Developer ID, but no team");
    return { status: "signed", detail: `Developer ID Application (${team})` };
  }
  if (/code object is not signed/.test(text)) return { status: "unsigned", detail: "not signed" };
  // an Authority line names a person: in CI this lands in a public log
  throw new Error(
    `codesign said nothing this script knows:\n${text.replace(/^Authority=.*$/gm, "Authority=(left out here)")}`,
  );
}

export interface AssembleInput {
  version: string;
  commit: string;
  dryRun: boolean;
  /** Where the files will be downloaded from: `<base>/download/<tag>/<file>`, `<base>/latest/download/<file>`. */
  base: string;
  /** The packages: meta.json and the file, each in a folder of its own (as CI's artifacts arrive). */
  metas: { meta: PackageMeta; dir: string }[];
  source?: string;
  /** What scripts/release/sources.ts fetched: its folder, with sources.json. */
  sources?: string;
  /** components.json and npm-sources.json, to check that the sources are those of what the packages carry */
  pins?: { components: Components; npm: NpmSources };
  docker?: { digest: string; platforms: string[] };
  /** Why a target has no package: the result of its job, or what a dry run left out. */
  missing: Partial<Record<Target | "server-docker", string>>;
  /** Fail for a desktop package that is not signed with a certificate (ad hoc counts as not signed). */
  requireSigned: boolean;
  /** GitHub's build provenance will be attested for every file: only then do the notes say how to check it. */
  attested?: boolean;
  created?: string;
  changes?: string;
}

export interface Assembled {
  manifest: Manifest;
  /** File name in the release → the file it is copied from. */
  files: Map<string, string>;
}

export async function assemble(input: AssembleInput): Promise<Assembled> {
  const { version } = input;
  if (!VERSION.test(version)) throw new Error(`not a version: ${version}`);
  const tag = `v${version}`;
  const base = input.base.replace(/\/+$/, "");
  const url = (file: string) => `${base}/download/${tag}/${file}`;
  const files = new Map<string, string>();
  const packages: Package[] = [];
  const unavailable: Manifest["unavailable"] = [];
  const seen = new Set<Target>();

  for (const { meta, dir } of input.metas) {
    if (!TARGETS.includes(meta.target)) throw new Error(`${dir}: unknown target ${meta.target}`);
    if (seen.has(meta.target)) throw new Error(`two packages for ${meta.target}`);
    seen.add(meta.target);
    if (meta.version !== version)
      throw new Error(`${meta.target}: built as ${meta.version}, the release is ${version}`);
    const want = releaseName(meta.target, version);
    if (meta.file !== want) throw new Error(`${meta.target}: the package is called ${meta.file}, expected ${want}`);
    const path = join(dir, meta.file);
    if (!existsSync(path)) throw new Error(`${meta.target}: ${path} is missing`);
    const sha256 = await sha256File(path);
    if (sha256 !== meta.sha256) throw new Error(`${meta.target}: SHA-256 is ${sha256}, the build said ${meta.sha256}`);
    // what the file says beats what the job says, where it can be read here
    const platform = PLATFORMS[meta.target];
    const signing =
      platform.format === "exe" ? peSignature(path) : platform.format === "deb" ? debSignature(path) : meta.signing;
    if (signing.status !== meta.signing.status)
      throw new Error(`${meta.target}: the job said ${meta.signing.status}, the file is ${signing.status}`);
    files.set(meta.file, path);
    packages.push({
      id: `desktop-${meta.target}`,
      edition: "desktop",
      target: meta.target,
      os: platform.os,
      arch: platform.arch,
      format: platform.format,
      label: platform.label,
      file: meta.file,
      url: url(meta.file),
      size: statSync(path).size,
      sha256,
      packageVersion: meta.packageVersion,
      requires: platform.requires,
      install: platform.install,
      signing,
      smoke: meta.smoke,
      builtOn: meta.builtOn,
      gelato: meta.gelato,
    });
  }
  for (const t of TARGETS)
    if (!seen.has(t))
      unavailable.push({
        id: `desktop-${t}`,
        label: PLATFORMS[t].label,
        reason: input.missing[t] ?? "not built in this run",
      });

  if (input.docker) {
    if (!/^sha256:[0-9a-f]{64}$/.test(input.docker.digest))
      throw new Error(`not an image digest: ${input.docker.digest}`);
    packages.push({
      id: "server-docker",
      edition: "server",
      format: "oci-image",
      label: "Server (Docker image)",
      image: `${IMAGE}:${version}`,
      digest: input.docker.digest,
      pull: `${IMAGE}@${input.docker.digest}`,
      platforms: input.docker.platforms,
      signing: {
        status: "unsigned",
        detail: "no cosign signature; BuildKit attaches its provenance attestation to the image",
      },
    });
  } else {
    unavailable.push({
      id: "server-docker",
      label: "Server (Docker image)",
      reason: input.missing["server-docker"] ?? "not pushed in this run",
    });
  }

  if (input.source) {
    const file = sourceName(version);
    files.set(file, input.source);
    packages.push({
      id: "source",
      edition: "source",
      format: "tar.gz",
      label: "Loge's source (AGPL-3.0-only)",
      file,
      url: url(file),
      size: statSync(input.source).size,
      sha256: await sha256File(input.source),
    });
  }
  unavailable.push(...NOT_BUILT);

  // the copyleft programs' sources: every one the packages need, of the versions they carry
  const sources: UpstreamSource[] = [];
  const desktops = packages.filter((p): p is DesktopPackage => p.edition === "desktop");
  if (input.sources && desktops.length) {
    if (!input.pins) throw new Error("sources without the pins they are checked against");
    const fetched = JSON.parse(readFileSync(join(input.sources, "sources.json"), "utf8")) as Fetched[];
    const bundled = desktops.some((p) => p.gelato === "bundled");
    if (desktops.some((p) => (p.gelato === "bundled") !== bundled))
      throw new Error("Gelato is bundled in some desktop packages, not in others");
    const need = groups(
      input.pins.components,
      input.pins.npm,
      desktops.map((p) => p.target),
      bundled,
    );
    for (const g of need) {
      const f = fetched.find((x) => x.component === g.component && x.version === g.version);
      if (!f) throw new Error(`no source for ${g.component} ${g.version} (${g.license})`);
      if (f.file !== archiveName(g.component, g.version))
        throw new Error(`${f.file}: not the name of a source archive`);
      const path = join(input.sources, f.file);
      if (!existsSync(path)) throw new Error(`${f.file} is missing`);
      const sha256 = await sha256File(path);
      if (sha256 !== f.sha256) throw new Error(`${f.file}: SHA-256 is ${sha256}, sources.json says ${f.sha256}`);
      const missingTargets = g.targets.filter((t) => !f.targets.includes(t));
      if (missingTargets.length) throw new Error(`${f.file} was fetched without ${missingTargets.join(", ")}`);
      files.set(f.file, path);
      sources.push({
        component: g.component,
        version: g.version,
        license: g.license,
        targets: g.targets,
        file: f.file,
        url: url(f.file),
        size: statSync(path).size,
        sha256,
      });
    }
  }

  // the image is pulled by digest from the registry; what a user downloads and runs are the desktop packages
  if (input.requireSigned) {
    const weak = packages.filter((p): p is DesktopPackage => p.edition === "desktop" && p.signing.status !== "signed");
    if (weak.length)
      throw new Error(
        `signing is required, but these are not signed: ${weak.map((p) => `${p.id} (${p.signing.status})`).join(", ")}`,
      );
  }

  const manifest: Manifest = {
    schema: SCHEMA,
    name: "Loge",
    version,
    tag,
    channel: channelOf(version),
    dryRun: input.dryRun,
    attested: input.attested ?? false,
    commit: input.commit,
    created: input.created ?? new Date().toISOString(),
    changes: (input.changes ?? "").trim(),
    links: {
      release: `${base}/tag/${tag}`,
      manifest: url(MANIFEST),
      // GitHub's "latest" skips drafts and pre-releases: for a beta the website takes the tag's own link
      latestManifest: `${base}/latest/download/${MANIFEST}`,
      checksums: url(SUMS),
      notes: url(NOTES),
    },
    packages,
    sources,
    unavailable,
    blockers: [...BLOCKERS, ...(desktops.length && !sources.length ? [NO_SOURCES] : [])],
  };
  return { manifest, files };
}

const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${Math.round(n / 1e6)} MB`);

/** The release notes: what changed, what to download, what is not there and why, and how to check a download. */
export function notes(m: Manifest, changes: string): string {
  const desktop = m.packages.filter((p): p is DesktopPackage => p.edition === "desktop");
  const image = m.packages.find((p): p is ImagePackage => p.edition === "server");
  const source = m.packages.find((p): p is SourcePackage => p.edition === "source");
  const weak = desktop.filter((p) => p.signing.status !== "signed");
  const lines = [
    `# Loge ${m.version}`,
    "",
    m.dryRun ? "> **Dry run.** Nothing of this was published; the links do not exist.\n" : "",
    m.channel === "beta"
      ? "> **Pre-release.** For testing. Loge Desktop offers it only to those who chose beta versions, the server's update check to nobody.\n"
      : "",
    "## Changes",
    "",
    changes.trim() || "- (no changes listed)",
    "",
    "## Downloads",
    "",
  ];
  if (desktop.length) {
    lines.push("| Loge Desktop | File | Size | Signature | Tested |", "|---|---|---|---|---|");
    for (const p of desktop)
      lines.push(
        `| ${p.label} | [${p.file}](${p.url}) | ${size(p.size)} | ${p.signing.status} | ${p.smoke === "passed" ? `desktop:smoke on ${p.builtOn}` : "not run"} |`,
      );
    lines.push("");
    for (const p of desktop) lines.push(`- **${p.label}:** ${p.requires}. ${p.install}`);
    lines.push("");
  } else lines.push("No Loge Desktop package in this release.", "");
  if (image)
    lines.push(
      `**Server:** \`docker pull ${image.image}\` (${image.platforms.join(", ")}), or by digest \`${image.pull}\`. The README describes the installation.`,
      "",
    );
  if (source) lines.push(`**Source:** [${source.file}](${source.url}) (${size(source.size)}).`, "");
  if (m.sources.length) {
    const total = m.sources.reduce((n, s) => n + s.size, 0);
    lines.push(
      `**Sources of the programs inside Loge Desktop** (${size(total)} together), for their licences; each archive's SOURCES.md says where every part comes from:`,
      "",
      ...m.sources.map((s) => `- [${s.file}](${s.url}) (${s.license}, ${size(s.size)})`),
      "",
    );
  }
  if (weak.length) {
    lines.push("## Signatures", "");
    for (const p of weak) lines.push(`- **${p.label}:** ${PLATFORMS[p.target].unsigned}`);
    lines.push("");
  }
  lines.push("## Not in this release", "");
  for (const u of m.unavailable) lines.push(`- **${u.label}:** ${u.reason}`);
  lines.push(
    "",
    "## Checking a download",
    "",
    `Every file is listed with its SHA-256 in [${SUMS}](${m.links.checksums}); [${MANIFEST}](${m.links.manifest}) has the same for programs.`,
    "",
    "```sh",
    `sha256sum --ignore-missing -c ${SUMS}       # Linux; macOS: shasum -a 256 --ignore-missing -c ${SUMS}`,
    ...(m.attested
      ? [`gh attestation verify <file> --repo ${REPO}  # built by this repository's release workflow`]
      : []),
    "```",
    "",
    "On Windows: `Get-FileHash <file>` and compare with the line in SHA256SUMS.",
    "",
  );
  if (m.blockers.length) {
    lines.push("## Open before this is published", "");
    for (const b of m.blockers) lines.push(`- ${b}`);
    lines.push("");
  }
  lines.push(`Built from ${m.commit}.`, "");
  return lines.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}

export const sums = (entries: [file: string, sha256: string][]) =>
  `${entries
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([f, h]) => `${h}  ${f}`)
    .join("\n")}\n`;

/** Everything a published release must satisfy, checked on the folder that is uploaded. Returns what is wrong. */
export async function verify(dir: string): Promise<string[]> {
  const bad: string[] = [];
  const present = new Set(readdirSync(dir));
  for (const f of [MANIFEST, SUMS, NOTES]) if (!present.has(f)) bad.push(`${f} is missing`);
  if (bad.length) return bad;
  const listed = new Map<string, string>();
  for (const line of readFileSync(join(dir, SUMS), "utf8").split("\n").filter(Boolean)) {
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (!m?.[1] || !m[2]) {
      bad.push(`${SUMS}: not a checksum line: ${line}`);
      continue;
    }
    listed.set(m[2], m[1]);
  }
  for (const f of present) {
    // the signature comes last, over a manifest that is not changed again
    if (f === SUMS || f === SIGNATURE) continue;
    if (/[^A-Za-z0-9._-]/.test(f)) bad.push(`${f}: a character a download link would have to escape`);
    const want = listed.get(f);
    if (!want) bad.push(`${f}: not in ${SUMS}`);
    else if ((await sha256File(join(dir, f))) !== want) bad.push(`${f}: does not match ${SUMS}`);
  }
  for (const f of listed.keys()) if (!present.has(f)) bad.push(`${SUMS} lists ${f}, which is not there`);

  const m = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Manifest;
  if (m.schema !== SCHEMA) bad.push(`${MANIFEST}: schema ${m.schema}, expected ${SCHEMA}`);
  if (!VERSION.test(m.version) || m.tag !== `v${m.version}`)
    bad.push(`${MANIFEST}: version ${m.version}, tag ${m.tag}`);
  const ids = new Set<string>();
  for (const p of m.packages) {
    if (ids.has(p.id)) bad.push(`${MANIFEST}: ${p.id} twice`);
    ids.add(p.id);
    if (p.edition === "server") continue;
    if (!present.has(p.file)) bad.push(`${MANIFEST}: ${p.id} names ${p.file}, which is not there`);
    else {
      if (listed.get(p.file) !== p.sha256) bad.push(`${MANIFEST}: ${p.id}'s SHA-256 differs from ${SUMS}`);
      if (statSync(join(dir, p.file)).size !== p.size) bad.push(`${MANIFEST}: ${p.id}'s size is wrong`);
    }
    if (!p.url.endsWith(`/download/${m.tag}/${p.file}`)) bad.push(`${MANIFEST}: ${p.id}'s link ${p.url}`);
    if (p.edition === "desktop" && p.file !== releaseName(p.target, m.version))
      bad.push(`${MANIFEST}: ${p.id} is called ${p.file}`);
  }
  for (const u of m.unavailable) if (ids.has(u.id)) bad.push(`${MANIFEST}: ${u.id} is both there and unavailable`);
  // a release of Loge Desktop carries the source of what it bundles, or says that it does not
  if (m.packages.some((p) => p.edition === "desktop") && !m.sources?.length && !m.blockers?.includes(NO_SOURCES))
    bad.push(`${MANIFEST}: Loge Desktop packages without their sources`);
  for (const s of m.sources ?? []) {
    if (!present.has(s.file)) bad.push(`${MANIFEST}: the source ${s.file} is not there`);
    else {
      if (listed.get(s.file) !== s.sha256) bad.push(`${MANIFEST}: ${s.file}'s SHA-256 differs from ${SUMS}`);
      if (statSync(join(dir, s.file)).size !== s.size) bad.push(`${MANIFEST}: ${s.file}'s size is wrong`);
    }
    if (!s.url.endsWith(`/download/${m.tag}/${s.file}`)) bad.push(`${MANIFEST}: ${s.file}'s link ${s.url}`);
  }
  const named = new Set([
    ...m.packages.flatMap((p) => ("file" in p ? [p.file] : [])),
    ...(m.sources ?? []).map((s) => s.file),
  ]);
  for (const f of present)
    if (![MANIFEST, SIGNATURE, SUMS, NOTES].includes(f) && !named.has(f))
      bad.push(`${f}: in the release, not in ${MANIFEST}`);
  return bad;
}

/** Whether Loge Desktop would take this release: signed with one of the keys it ships, and readable for its updater. */
export function signatureProblem(dir: string, keys: readonly string[]): string | undefined {
  if (!keys.length) return "scripts/desktop/update.json has no key: no Loge Desktop can take this release as an update";
  if (!existsSync(join(dir, SIGNATURE))) return `${SIGNATURE} is missing: sign the manifest (docs/release.md)`;
  try {
    const m = readRelease(readFileSync(join(dir, MANIFEST)), readFileSync(join(dir, SIGNATURE), "utf8"), keys);
    if (!TARGETS.some((t) => m.package(t))) return "no Loge Desktop package in it";
    for (const t of TARGETS) m.package(t);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}
