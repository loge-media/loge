// The sources of what Loge Desktop ships under a copyleft licence (docs/release.md, "Sources"). The GPL, AGPL, LGPL
// and MPL ask that whoever passes on the program in executable form also gives its source, or the means to get it
// from the same place: so a release attaches, next to the packages, one archive per such component, with the source
// of exactly the version the packages carry and of what its build linked in.
//
//   node scripts/release/sources.ts fetch --out DIR [--targets linux-x64,…] [--without-gelato]
//       Fetches every pinned source (scripts/desktop/components.json "sources", scripts/desktop/npm-sources.json),
//       checks each pin, and writes DIR/source-<component>-<version>.tar and DIR/sources.json (for assemble).
//
// A pin is a SHA-256 for a tarball, a commit for git (a tag would be moved), a revision for Subversion. Each archive is
// a tar of the fetched tarballs and of .tar.gz files of each checkout, without .git, with SOURCES.md saying what is
// what and where it came from.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type Source =
  | { name: string; url: string; sha256: string; size: number; note?: string; package?: string }
  | {
      name: string;
      git: string;
      commit: string;
      /** the build also checks out the submodules (pinned by the commit) */
      submodules?: true;
      /** the build runs utils/git-sync-deps, which checks out the commits named in the tree's DEPS */
      deps?: "git-sync-deps";
      /** only these paths of the tree make up the source (a library inside a larger repository) */
      paths?: string[];
      note?: string;
      /** the NuGet package (Id/Version) this is the source of */
      package?: string;
    }
  | { name: string; svn: string; rev: number; note?: string };

/** Licences that ask for the source with the program: also "GPLv3", "LGPLv2.1+" and the weaker file-based ones. */
export const COPYLEFT = /\b(A?GPL|LGPL|MPL|EPL|EUPL|CDDL|OSL)(?![A-Za-z])|\b(A?GPL|LGPL)v\d/;

/** Licences that ask for the notice, not for the source: what the NuGet packages in Jellyfin may be under. */
export const PERMISSIVE = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "MS-PL",
  "ISC",
  "Zlib",
  "0BSD",
  "Unlicense",
  "MIT OR Apache-2.0",
  "Apache-2.0 OR MIT",
  "Unicode-DFS-2016",
]);
/** Asks for attribution and the licence's link with unmodified copies; ShareAlike binds changed ones only. */
export const ATTRIBUTION = new Set(["CC-BY-SA-4.0", "CC-BY-4.0"]);

/** scripts/desktop/notices/jellyfin-<version>.json, written by scripts/desktop/nuget-notices.ts */
export interface NoticeFile {
  jellyfin: string;
  generated: string;
  /** target → "Id/Version" of each package in its jellyfin.deps.json */
  targets: Record<string, string[]>;
  packages: Record<
    string,
    {
      license: string;
      from: string;
      copyright?: string;
      project?: string;
      /**
       * Its licence and notice texts, by SHA-256: fetched by the build, not kept here (they name third parties). With
       * archive, url is the package (.nupkg, pinned by archive.sha256) and name the file inside it; else url is the text.
       */
      files: { name: string; sha256: string; url: string; archive?: { sha256: string } }[];
    }
  >;
}

export interface Component {
  version: string;
  license: string;
  url: string;
  sha256: string;
  sources?: Source[];
}
export type Components = Record<string, Record<string, Component>>;
export type NpmSources = Record<string, { license: string; packages: string[]; sources: Source[] }>;

export interface Group {
  component: string;
  version: string;
  license: string;
  targets: string[];
  /** each source once, with the targets whose build used it */
  sources: { source: Source; targets: string[] }[];
}

export const archiveName = (component: string, version: string) => `source-${component}-${version}.tar`;

/** "name@version" of an npm package, scoped ones too. */
export function npmId(id: string): [string, string] {
  const at = id.lastIndexOf("@");
  if (at <= 0) throw new Error(`${id} is not name@version`);
  return [id.slice(0, at), id.slice(at + 1)];
}

/**
 * What a component's licence string asks for. It names one licence or several ("MIT (packaging), Unicode-DFS-2016
 * (ICU)"); one that is neither copyleft nor known to be permissive is "unknown", so a new one is looked at, not skipped.
 */
export function licenseKind(license: string): "copyleft" | "permissive" | "unknown" {
  if (COPYLEFT.test(license)) return "copyleft";
  const ids = license
    .split(/,|\bAND\b/)
    .map((part) => part.replace(/\(.*?\)/g, "").trim())
    .filter(Boolean);
  return ids.length && ids.every((id) => PERMISSIVE.has(id)) ? "permissive" : "unknown";
}

/** The same repository at the same commit is one archive, whatever each target fetches of it. */
const keyOf = (s: Source) =>
  "url" in s ? `url ${s.sha256}` : "git" in s ? `git ${s.git}@${s.commit}` : `svn ${s.svn}@${s.rev}`;

/** One pin for what two targets fetch of the same commit: all of what either needs. */
function union(a: Source, b: Source): Source {
  if (!("git" in a) || !("git" in b)) return a;
  const paths = a.paths && b.paths ? [...new Set([...a.paths, ...b.paths])] : undefined;
  const { paths: _p, submodules: _s, deps: _d, ...rest } = a;
  return {
    ...rest,
    ...(paths ? { paths } : {}),
    ...(a.submodules || b.submodules ? { submodules: true } : {}),
    ...((a.deps ?? b.deps) ? { deps: a.deps ?? b.deps } : {}),
  };
}

/** What a release with these targets has to carry, one group per component and version. */
export function groups(all: Components, npm: NpmSources, targets: string[], withGelato = true): Group[] {
  const out = new Map<string, Group>();
  for (const t of targets) {
    const comps = all[t];
    if (!comps) throw new Error(`no such target: ${t}`);
    for (const [name, c] of Object.entries(comps)) {
      if (name === "gelato" && !withGelato) continue;
      if (!COPYLEFT.test(c.license)) continue;
      const id = `${name}@${c.version}`;
      const g = out.get(id) ?? { component: name, version: c.version, license: c.license, targets: [], sources: [] };
      g.targets.push(t);
      for (const s of c.sources ?? []) {
        const have = g.sources.find((x) => keyOf(x.source) === keyOf(s));
        if (have) {
          have.targets.push(t);
          have.source = union(have.source, s);
        } else g.sources.push({ source: s, targets: [t] });
      }
      out.set(id, g);
    }
  }
  for (const [id, n] of Object.entries(npm)) {
    const [component, version] = npmId(id);
    out.set(id, {
      component,
      version,
      license: n.license,
      targets: [...targets],
      sources: n.sources.map((source) => ({ source, targets: [...targets] })),
    });
  }
  return [...out.values()].sort((a, b) => a.component.localeCompare(b.component));
}

/** What is wrong with the pins: empty when every copyleft component, and package in Jellyfin, has its source. */
export function problems(all: Components, npm: NpmSources, notices: NoticeFile[]): string[] {
  const out: string[] = [];
  const check = (where: string, s: Source) => {
    if (!s.name) out.push(`${where}: a source without a name`);
    if ("url" in s) {
      if (!/^https:\/\//.test(s.url)) out.push(`${where} ${s.name}: not https: ${s.url}`);
      if (!/^[0-9a-f]{64}$/.test(s.sha256)) out.push(`${where} ${s.name}: no SHA-256`);
      if (!(s.size > 0)) out.push(`${where} ${s.name}: no size`);
    } else if ("git" in s) {
      if (!/^https:\/\//.test(s.git)) out.push(`${where} ${s.name}: not https: ${s.git}`);
      if (!/^[0-9a-f]{40}$/.test(s.commit)) out.push(`${where} ${s.name}: ${s.commit} is not a commit`);
    } else if ("svn" in s) {
      if (!/^https:\/\//.test(s.svn) || !Number.isInteger(s.rev)) out.push(`${where} ${s.name}: no revision`);
    } else out.push(`${where}: ${JSON.stringify(s)} is no source this script fetches`);
  };
  for (const [t, comps] of Object.entries(all))
    for (const [name, c] of Object.entries(comps)) {
      const where = `${t} ${name}`;
      const kind = licenseKind(c.license);
      if (kind === "unknown") out.push(`${where}: ${c.license} is not a licence Loge knows`);
      if (kind === "copyleft" && !c.sources?.length) out.push(`${where}: ${c.license}, but no sources`);
      for (const s of c.sources ?? []) check(where, s);
      // what Loge builds from a tarball is its own source
      if (name === "aiostreams" && !c.sources?.some((s) => "url" in s && s.url === c.url && s.sha256 === c.sha256))
        out.push(`${where}: the source is not the tarball it is built from`);
      if (name === "ffmpeg" && !c.sources?.some((s) => s.name === "jellyfin-ffmpeg"))
        out.push(`${where}: no jellyfin-ffmpeg in its sources`);
    }
  for (const [id, n] of Object.entries(npm)) {
    if (id.lastIndexOf("@") <= 0) out.push(`npm ${id}: not name@version`);
    if (!n.sources.length) out.push(`npm ${id}: no sources`);
    for (const s of n.sources) check(`npm ${id}`, s);
  }
  for (const n of notices) {
    const jellyfin = Object.entries(all).filter(([, c]) => c.jellyfin?.version === n.jellyfin);
    for (const [t, keys] of Object.entries(n.targets))
      for (const key of keys) if (!n.packages[key]) out.push(`Jellyfin ${n.jellyfin} ${t}: ${key} has no entry`);
    for (const [key, p] of Object.entries(n.packages)) {
      if (!p.license) out.push(`Jellyfin ${n.jellyfin} ${key}: no licence`);
      else if (PERMISSIVE.has(p.license) || ATTRIBUTION.has(p.license)) {
        // the notice, but no source
      } else if (!COPYLEFT.test(p.license))
        out.push(`Jellyfin ${n.jellyfin} ${key}: ${p.license} is not a licence Loge knows`);
      else
        for (const [t, c] of jellyfin)
          if (!c.jellyfin?.sources?.some((s) => "package" in s && s.package === key))
            out.push(`${t} jellyfin: ${key} is ${p.license}, but has no source`);
      if (!p.files.length) out.push(`Jellyfin ${n.jellyfin} ${key}: no licence text`);
      for (const f of p.files)
        if (
          !/^https:\/\//.test(f.url) ||
          !/^[0-9a-f]{64}$/.test(f.sha256) ||
          (f.archive && !/^[0-9a-f]{64}$/.test(f.archive.sha256))
        )
          out.push(`Jellyfin ${n.jellyfin} ${key}: ${f.name} is not pinned`);
    }
  }
  return out;
}

/** The libraries of a Jellyfin archive's deps.json: NuGet packages and runtime packs, as "Id/Version". */
export function nugetOf(deps: string): string[] {
  const libs = (JSON.parse(deps) as { libraries: Record<string, { type: string }> }).libraries;
  return Object.entries(libs)
    .filter(([, l]) => l.type === "package" || l.type === "runtimepack")
    .map(([key]) => key.replace(/^runtimepack\./, ""))
    .sort((a, b) => a.localeCompare(b));
}

/** What differs between the deps.json Loge ships and the notice checked in for it; empty when they agree. */
export function noticeDrift(deps: string, n: NoticeFile | undefined, target: string): string[] {
  if (!n) return ["no notice is checked in for this Jellyfin (node scripts/desktop/nuget-notices.ts)"];
  const want = new Set(n.targets[target] ?? []);
  const have = new Set(nugetOf(deps));
  return [
    ...[...have].filter((k) => !want.has(k)).map((k) => `${k} is in Jellyfin, not in the notice`),
    ...[...want].filter((k) => !have.has(k)).map((k) => `${k} is in the notice, not in Jellyfin`),
  ];
}

/** licenses/jellyfin-nuget.md of a package: each NuGet package in its Jellyfin, its licence, and the texts. */
export function noticeMarkdown(
  n: NoticeFile,
  target: string,
  sourceOf: (pkg: string) => string | undefined,
  texts: Record<string, string>,
): string {
  const keys = n.targets[target] ?? [];
  const rows = keys.map((k) => {
    const p = n.packages[k];
    if (!p) throw new Error(`${k}: not in the notice`);
    const src = sourceOf(k);
    return `| ${k.replace("/", " | ")} | ${p.license}${src ? ` (source: ${src})` : ""} | ${(p.copyright ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ")} | ${p.project ?? ""} |`;
  });
  const shas = [...new Set(keys.flatMap((k) => n.packages[k]?.files.map((f) => f.sha256) ?? []))];
  const missing = shas.filter((h) => texts[h] === undefined);
  if (missing.length) throw new Error(`licence texts not fetched: ${missing.join(", ")}`);
  const users = (h: string) => keys.filter((k) => n.packages[k]?.files.some((f) => f.sha256 === h));
  return `# The NuGet packages inside Jellyfin ${n.jellyfin}

Jellyfin is GPL-2.0 (jellyfin.txt). It is made of these packages from nuget.org (its jellyfin.deps.json), each under
its own licence. Read from each package's nuspec and the licence and notice files inside it
(scripts/desktop/nuget-notices.ts, ${n.generated}).

| Package | Version | Licence | Copyright or authors | Project |
|---|---|---|---|---|
${rows.join("\n")}

${shas.map((h) => `## ${users(h).join(", ")}\n\n\`\`\`\`text\n${(texts[h] ?? "").trim()}\n\`\`\`\`\n`).join("\n")}`;
}

/** Each package folder below a node_modules: pnpm's store (.pnpm/<entry>/node_modules) and a hoisted tree, nested ones too. */
export function* packagesIn(modules: string): Generator<string> {
  if (!existsSync(modules)) return;
  for (const e of readdirSync(modules, { withFileTypes: true })) {
    // links point into .pnpm, which is walked itself
    if (!e.isDirectory()) continue;
    const at = join(modules, e.name);
    if (e.name === ".pnpm") {
      for (const entry of readdirSync(at, { withFileTypes: true }))
        if (entry.isDirectory()) yield* packagesIn(join(at, entry.name, "node_modules"));
    } else if (e.name.startsWith("@")) {
      for (const p of readdirSync(at, { withFileTypes: true }))
        if (p.isDirectory()) {
          yield join(at, p.name);
          yield* packagesIn(join(at, p.name, "node_modules"));
        }
    } else if (!e.name.startsWith(".")) {
      yield at;
      yield* packagesIn(join(at, "node_modules"));
    }
  }
}

/** The npm packages installed in a folder whose licence asks for the source, and that have none in npm. */
export function npmProblems(dir: string, npm: NpmSources): string[] {
  const modules = join(dir, "node_modules");
  if (!existsSync(modules)) return [`${modules} is missing`];
  const out = new Set<string>();
  for (const at of packagesIn(modules)) {
    const pj = join(at, "package.json");
    if (!existsSync(pj)) continue;
    const p = JSON.parse(readFileSync(pj, "utf8")) as {
      name?: string;
      version?: string;
      license?: string | { type?: string };
      licenses?: { type?: string }[];
    };
    if (!p.name || !p.version) continue;
    const license = [
      typeof p.license === "string" ? p.license : (p.license?.type ?? ""),
      ...(p.licenses ?? []).map((l) => l.type ?? ""),
    ].join(" ");
    if (!COPYLEFT.test(license)) continue;
    const { name, version } = p;
    const covered = Object.entries(npm).some(
      ([id, n]) => id.endsWith(`@${version}`) && (id === `${name}@${version}` || n.packages.includes(name)),
    );
    if (!covered)
      out.add(`${name}@${version} is ${license}, but scripts/desktop/npm-sources.json has no source for it`);
  }
  return [...out].sort();
}

function sh(cmd: string, args: string[], cwd?: string): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 1 << 26,
  }).trim();
}
/** seconds between tries of a fetch, times the try's number */
export const retry = { wait: 5 };
const tries = (f: () => void) => {
  for (let i = 0; ; i++)
    try {
      return f();
    } catch (e) {
      if (i === 2) throw e;
      if (retry.wait) execFileSync("sleep", [String(retry.wait * (i + 1))]);
    }
};

/** A tar.gz that is the same for the same files: sorted, no owners, no times. */
function tgz(from: string, paths: string[], to: string) {
  sh("tar", [
    "--sort=name",
    "--mtime=@0",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "--exclude=.git",
    "-czf",
    to,
    "-C",
    from,
    ...paths,
  ]);
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Fetches one source into dir, checks its pin; returns the file's name. */
export async function fetchSource(s: Source, dir: string, work: string): Promise<string> {
  if ("url" in s) {
    const file = `${s.name}${/\.(tar\.(gz|xz|bz2)|tgz|zip)$/.exec(s.url)?.[0] ?? ""}`;
    const to = join(dir, file);
    for (let i = 0; ; i++) {
      // a dropped connection (a kept-alive socket the server closed meanwhile) is tried again like an HTTP error
      let why: string;
      try {
        const r = await fetch(s.url, {
          redirect: "follow",
          headers: { "user-agent": "loge-sources" },
          signal: AbortSignal.timeout(600_000),
        });
        if (r.ok) {
          writeFileSync(to, Buffer.from(await r.arrayBuffer()));
          break;
        }
        why = `HTTP ${r.status}`;
      } catch (e) {
        const cause = (e as { cause?: { code?: string; message?: string } }).cause;
        why = `${(e as Error).message}${cause ? ` (${cause.code ?? cause.message})` : ""}`;
      }
      if (i === 2) throw new Error(`${s.name}: ${s.url}: ${why}`);
      await new Promise((ok) => setTimeout(ok, retry.wait * 1000 * (i + 1)));
    }
    const got = sha256(to);
    if (got !== s.sha256) throw new Error(`${s.name}: ${s.url} has SHA-256 ${got}, pinned ${s.sha256}`);
    return file;
  }
  const at = join(work, s.name);
  rmSync(at, { recursive: true, force: true });
  if ("svn" in s) {
    tries(() => sh("svn", ["export", "-q", "--non-interactive", "-r", String(s.rev), `${s.svn}@${s.rev}`, at]));
    const file = `${s.name}-r${s.rev}.tar.gz`;
    tgz(work, [s.name], join(dir, file));
    return file;
  }
  sh("git", ["init", "-q", at]);
  sh("git", ["-C", at, "remote", "add", "origin", s.git]);
  const filter = s.paths ? ["--filter=blob:none"] : [];
  if (s.paths) sh("git", ["-C", at, "sparse-checkout", "set", "--no-cone", ...s.paths]);
  try {
    tries(() => sh("git", ["-C", at, "fetch", "-q", "--depth=1", ...filter, "origin", s.commit]));
  } catch {
    // a server that will not give out a commit by its id: all of it, then the commit
    tries(() => sh("git", ["-C", at, "fetch", "-q", "--tags", ...filter, "origin"]));
  }
  sh("git", ["-C", at, "-c", "advice.detachedHead=false", "checkout", "-q", s.commit]);
  const head = sh("git", ["-C", at, "rev-parse", "HEAD"]);
  if (head !== s.commit) throw new Error(`${s.name}: checked out ${head}, pinned ${s.commit}`);
  if (s.submodules) tries(() => sh("git", ["-C", at, "submodule", "update", "-q", "--init", "--recursive"]));
  if (s.deps === "git-sync-deps") tries(() => sh("python3", ["utils/git-sync-deps"], at));
  const file = `${s.name}-${s.commit.slice(0, 12)}.tar.gz`;
  tgz(work, s.paths ? s.paths.map((p) => join(s.name, p)) : [s.name], join(dir, file));
  return file;
}

function index(g: Group, files: string[]): string {
  const origin = (s: Source) =>
    "url" in s
      ? `${s.url} (SHA-256 ${s.sha256})`
      : "git" in s
        ? `${s.git} at commit ${s.commit}${s.paths ? `, only ${s.paths.join(", ")}` : ""}${s.submodules ? ", with its submodules" : ""}${s.deps ? ", with what its utils/git-sync-deps checks out (DEPS)" : ""}`
        : `${s.svn} at revision ${s.rev}`;
  const rows = g.sources.map(
    ({ source, targets }, i) =>
      `| ${files[i]} | ${origin(source)} | ${targets.length === g.targets.length ? "all" : targets.join(", ")} | ${[("package" in source && source.package) || "", source.note ?? ""].filter(Boolean).join("; ")} |`,
  );
  return `# Sources of ${g.component} ${g.version} in Loge Desktop

Licence: ${g.license}. In the packages for: ${g.targets.join(", ")}.

Each file below is the source as it was fetched for this release, its pin checked: a tarball by its SHA-256, a git
checkout by its commit (a .tar.gz of the tree, without .git), Subversion by its revision.

| File | From | Built into | Note |
|---|---|---|---|
${rows.join("\n")}
`;
}

export interface Fetched {
  component: string;
  version: string;
  license: string;
  targets: string[];
  file: string;
  size: number;
  sha256: string;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" }, targets: { type: "string" }, "without-gelato": { type: "boolean" } },
  });
  const [cmd] = positionals;
  if (cmd !== "fetch" || !values.out) throw new Error("sources.ts fetch --out DIR [--targets …] [--without-gelato]");
  const all = JSON.parse(readFileSync(join(root, "scripts/desktop/components.json"), "utf8")) as Components;
  const npm = JSON.parse(readFileSync(join(root, "scripts/desktop/npm-sources.json"), "utf8")) as NpmSources;
  const targets = values.targets ? values.targets.split(",") : Object.keys(all);
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const list: Fetched[] = [];
  for (const g of groups(all, npm, targets, !values["without-gelato"])) {
    const name = archiveName(g.component, g.version);
    const base = name.replace(/\.tar$/, "");
    // next to the output, not in a temp folder that may be small (a RAM disk)
    const work = join(out, ".work");
    const dir = join(work, "out", base);
    mkdirSync(dir, { recursive: true });
    const files: string[] = [];
    for (const { source } of g.sources) {
      console.log(`${g.component}: ${source.name}`);
      files.push(await fetchSource(source, dir, join(work, "src")));
    }
    writeFileSync(join(dir, "SOURCES.md"), index(g, files));
    sh("tar", [
      "--sort=name",
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "-cf",
      join(out, name),
      "-C",
      join(work, "out"),
      base,
    ]);
    rmSync(work, { recursive: true, force: true });
    const size = statSync(join(out, name)).size;
    list.push({ ...g, file: name, size, sha256: sha256(join(out, name)), sources: undefined } as unknown as Fetched);
    console.log(`${name}: ${(size / 1e6).toFixed(1)} MB`);
  }
  writeFileSync(
    join(out, "sources.json"),
    `${JSON.stringify(
      list.map(({ component, version, license, targets, file, size, sha256 }) => ({
        component,
        version,
        license,
        targets,
        file,
        size,
        sha256,
      })),
      null,
      2,
    )}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main().catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
