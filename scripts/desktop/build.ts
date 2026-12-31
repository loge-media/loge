// Builds Loge Desktop: a folder that runs as it is, and a .deb, .dmg or installer of it. Needs network on the first run:
// downloads are pinned by SHA-256 in components.json. They and the built AIOStreams stay in the cache; build a release with
// an empty one (--cache). Needs Node 24, tar, xz and unzip on the PATH, for Linux also dpkg-deb, for Windows makensis.
//
//   node scripts/desktop/build.ts [--target linux-x64|macos-arm64|windows-x64] [--mac SSH_HOST] [--windows SSH_HOST]
//                                 [--windows-programs DIR] [--out DIR] [--cache DIR] [--no-package] [--without-gelato]
//                                 [--update FILE] [--as-version VERSION]
//
// --update and --as-version are for testing updates only: another update.json (its own releases and keys, docs/desktop.md)
// and another version of Loge than the one in versions.json. Their packages are not to be given to anybody.
//
// The Mac app can be built on Linux, too, with a Mac at hand over ssh (--mac): it compiles two small programs, signs the
// app and makes the disk image, in ~/Library/Caches/loge-desktop-build. It needs the Command Line Tools, nothing else.
// The Windows app is built on Linux with a Windows at hand over ssh (--windows): it compiles the window and a helper with
// the C# compiler of Windows itself, in %LOCALAPPDATA%\loge-desktop-build. Nothing has to be installed there.
// Or they were compiled already (--windows-programs DIR, Loge.exe and loge-helper.exe): CI compiles them in a Windows job
// with scripts/desktop/windows-programs.ps1, which runs the same files/windows/compile.ps1.
//
// Result: <out>/loge-desktop/ {loge-desktop, app/, runtime/, licenses/} and <out>/loge-desktop_<version>_amd64.deb, or
// <out>/macos/Loge.app with the same in Contents/Resources, and Loge_<version>_arm64.dmg in the Mac's cache folder, or
// <out>/windows/Loge/ {Loge.exe, app/, runtime/, licenses/} and <out>/Loge-Setup-<version>-x64.exe.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { signinFiles } from "../../src/desktop/open.ts";
import { publicKey } from "../../src/desktop/update/minisign.ts";
import { type Source, safeUrl } from "../../src/desktop/update/release.ts";
import { installedIn, noticeProblems, noticeText } from "../licences/notices.ts";
import {
  archiveName,
  COPYLEFT,
  type NoticeFile,
  type NpmSources,
  noticeDrift,
  noticeMarkdown,
  npmId,
  npmProblems,
  type Source as Pin,
} from "../release/sources.ts";
import { download } from "./download.ts";
import { type LibraryNotices, libraryMarkdown, textsFor } from "./library-notices.ts";
import { licenceProblems } from "./licences.ts";
import { withoutAbsent } from "./lockfile.ts";
import { buildName, packageVersion } from "./names.ts";
import { sourceAddress } from "./source.ts";

interface Download {
  url: string;
  sha256: string;
}
interface Component extends Download {
  version: string;
  license: string;
  source: string;
  licenseText?: Download;
  /** what a release attaches as this component's source (scripts/release/sources.ts) */
  sources?: Pin[];
}

const HOST = `${process.platform === "darwin" ? "macos" : process.platform}-${process.arch}`;
/** Of the Node in the bundle; the other programs run on older ones. */
const MIN_MACOS = "13.5";
/** 2.x of Debian 12 (2.36) and Ubuntu 22.04 (2.35). Jellyfin's own SQLite needs 2.34; a newer need must not slip in. */
const MAX_GLIBC = 34;

const root = fileURLToPath(new URL("../..", import.meta.url));
const files = join(root, "scripts", "desktop", "files");
const { values } = parseArgs({
  options: {
    out: { type: "string", default: join(root, "dist", "desktop") },
    cache: {
      type: "string",
      default: join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "loge-desktop-build"),
    },
    target: { type: "string", default: HOST },
    mac: { type: "string" },
    windows: { type: "string" },
    "windows-programs": { type: "string" },
    "no-package": { type: "boolean", default: false },
    "without-gelato": { type: "boolean", default: false },
    update: { type: "string", default: join(root, "scripts", "desktop", "update.json") },
    "as-version": { type: "string" },
  },
});
const { out, cache, target } = values;
const mac = target === "macos-arm64";
const win = target === "windows-x64";
type Name = "node" | "jellyfin" | "ffmpeg" | "icu" | "gelato" | "aiostreams" | "better-sqlite3" | "webview2";
const all = JSON.parse(readFileSync(join(root, "scripts/desktop/components.json"), "utf8")) as Record<
  string,
  Record<Name, Component>
>;
const components = all[target] as Record<Name, Component>;
if (!components) throw new Error(`no such target: ${target} (there are ${Object.keys(all).join(", ")})`);
if (!all[HOST] || (!mac && !win && target !== HOST) || (win && HOST !== "linux-x64"))
  throw new Error(`${target} cannot be built on ${HOST}`);
if (mac && HOST !== target && !values.mac) throw new Error("the Mac app needs a Mac: --mac SSH_HOST");
if (win && !values.windows && !values["windows-programs"])
  throw new Error("the Windows app needs a Windows: --windows SSH_HOST, or --windows-programs DIR compiled there");
/**
 * The packages for the target; what is not built for it must be replaced afterwards. Windows: no links between packages
 * (an installer cannot carry them, src/desktop/aiostreams-windows.ts resolves AIOStreams' own) and no install scripts, which
 * would build for Linux.
 */
const FOR_TARGET = mac
  ? ["--os=darwin", "--cpu=arm64"]
  : win
    ? ["--os=win32", "--cpu=x64", "--config.node-linker=hoisted", "--ignore-scripts"]
    : [];
const pins = JSON.parse(readFileSync(join(root, "versions.json"), "utf8")) as { loge: string };
if (values["as-version"]) pins.loge = values["as-version"];
const { loge } = pins;

const t0 = Date.now();
const say = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${m}`);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function sh(cmd: string, args: string[], cwd = root, env: Record<string, string> = {}): void {
  try {
    execFileSync(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: "pipe", maxBuffer: 256 * 1024 * 1024 });
  } catch (e) {
    const { stdout, stderr } = e as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(`${cmd} ${args.join(" ")} failed:\n${`${stdout ?? ""}${stderr ?? ""}`.slice(-4000)}`);
  }
}

/** The file from the cache or the network; never one whose hash is not the pinned one. */
async function fetched(d: Download): Promise<string> {
  const path = join(cache, "downloads", d.sha256);
  if (existsSync(path) && sha(readFileSync(path)) === d.sha256) return path;
  say(`downloading ${d.url}`);
  const body = await download(d.url, undefined, say);
  if (sha(body) !== d.sha256) throw new Error(`${d.url}: SHA-256 is ${sha(body)}, pinned is ${d.sha256}`);
  mkdirSync(join(cache, "downloads"), { recursive: true });
  writeFileSync(`${path}.part`, body);
  renameSync(`${path}.part`, path);
  return path;
}

function untar(archive: string, to: string, strip: number): void {
  mkdirSync(to, { recursive: true });
  if (!archive.endsWith(".zip") && readFileSync(archive).subarray(0, 4).toString("latin1") !== "PK\x03\x04") {
    sh("tar", ["-xf", archive, "-C", to, `--strip-components=${strip}`, "--no-same-owner"]);
    return;
  }
  // a zip: unzip has no --strip-components
  const tmp = `${to}.unzip`;
  rmSync(tmp, { recursive: true, force: true });
  sh("unzip", ["-q", archive, "-d", tmp]);
  let from = tmp;
  for (let i = 0; i < strip; i++) {
    const [only, ...more] = readdirSync(from);
    if (!only || more.length) throw new Error(`${archive}: not one folder at the top`);
    from = join(from, only);
  }
  for (const f of readdirSync(from)) renameSync(join(from, f), join(to, f));
  rmSync(tmp, { recursive: true, force: true });
}

/** Where the Mac works, seen from its home folder. */
const MAC_DIR = "Library/Caches/loge-desktop-build";
const SSH = ["ssh", "-o", "BatchMode=yes"];
/** Run a shell script in MAC_DIR on this Mac or the one behind --mac. */
function onMac(script: string): string {
  const text = `set -eu\nmkdir -p "$HOME/${MAC_DIR}"; cd "$HOME/${MAC_DIR}"\n${MAC_FETCH}\n${script}`;
  const [cmd = "", ...args] = values.mac ? [...SSH, values.mac, "/bin/bash -s"] : ["/bin/bash", "-s"];
  return execFileSync(cmd, args, { input: text, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}
/** Copy the contents of a folder to (or, with `back`, from) a folder in MAC_DIR; only what differs. */
function sync(local: string, there: string, back = false): void {
  const at = values.mac ? `${values.mac}:${MAC_DIR}/${there}/` : `${join(homedir(), MAC_DIR, there)}/`;
  const via = values.mac ? ["-z", "-e", SSH.join(" ")] : [];
  // by content: a new release may have files of the same size and date
  sh("rsync", ["-a", "--checksum", "--delete", ...via, ...(back ? [at, `${local}/`] : [`${local}/`, at])]);
}
/**
 * The Mac fetches the large archives itself: `unpack URL SHA256 TAR_OPTIONS…`, the hash checked every time. In chains,
 * because "set -e" does not count inside $(…), and a tar without a file name waits for input.
 */
const MAC_FETCH = `fetch() {
  f="$PWD/downloads/$2"
  { [ -f "$f" ] && good "$2" "$f"; } ||
    { mkdir -p downloads && curl -fsSL -o "$f.part" "$1" && good "$2" "$f.part" && mv "$f.part" "$f"; } || return 1
  echo "$f"
}
good() { echo "$1  $2" | shasum -a 256 -c - >&2; }
unpack() { a=$(fetch "$1" "$2") || { echo "$1: not the pinned file" >&2; exit 1; }; shift 2; tar -xf "$a" "$@"; }`;
const unpack = (c: Component) => `unpack '${c.url}' ${c.sha256}`;

/** The folder of one of AIOStreams' packages, in pnpm's layout or in the flat one of the Windows build. */
function packageIn(aio: string, name: string): string {
  const flat = join(aio, "node_modules", name);
  if (existsSync(flat) && !lstatSync(flat).isSymbolicLink()) return flat;
  const [dir = ""] = readdirSync(join(aio, "node_modules/.pnpm")).filter((d) => d.startsWith(`${name}@`));
  return join(aio, "node_modules/.pnpm", dir, "node_modules", name);
}

/** Links and pnpm's command shims, which a Windows installer cannot carry; nothing needs them at run time. */
function unlink(dir: string): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink() || (e.isDirectory() && e.name === ".bin")) rmSync(p, { recursive: true, force: true });
    else if (e.isDirectory()) unlink(p);
  }
}

/** The pinned prebuilt better-sqlite3 for the target, in place of what the install made for this computer. */
async function sqliteFor(rt: string): Promise<void> {
  const sqlite = packageIn(rt, "better-sqlite3");
  const { version } = JSON.parse(readFileSync(join(sqlite, "package.json"), "utf8")) as { version: string };
  const pinned = components["better-sqlite3"];
  if (version !== pinned.version) throw new Error(`better-sqlite3 ${version} is used, ${pinned.version} is pinned`);
  untar(await fetched(pinned), sqlite, 0);
}

/** The two programs only a Mac can compile: the app's window, and AIOStreams' yEnc addon. Kept in the cache. */
function macPrograms(yencode: string): string {
  const main = join(files, "macos", "Loge.m");
  const pins = `${components.node.sha256} ${components.aiostreams.sha256}`;
  const key = sha(Buffer.from(`${pins} ${macPrograms.toString()} ${readFileSync(main)}`)).slice(0, 16);
  const done = join(cache, `macos-programs-${key}`);
  if (existsSync(done)) return done;
  say("compiling the launcher and the yEnc addon on the Mac");
  const work = join(cache, "macos-programs.part");
  rmSync(work, { recursive: true, force: true });
  // cpSync would keep pnpm's links
  sh("cp", ["-RL", yencode, work]);
  rmSync(join(work, "build"), { recursive: true, force: true });
  cpSync(main, join(work, "Loge.m"));
  onMac("mkdir -p programs");
  sync(work, "programs");
  onMac(`rm -rf node && mkdir node && ${unpack(components.node)} -C node --strip-components=1
export PATH="$PWD/node/bin:/usr/bin:/bin" npm_config_nodedir="$PWD/node"
cd programs && node ../node/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild >&2
mkdir -p result && cp build/Release/yencode.node result/
/usr/bin/clang -arch arm64 -mmacosx-version-min=${MIN_MACOS} -O2 -Wall -Werror -fobjc-arc -framework Cocoa -framework WebKit -o result/Loge Loge.m
rm -rf ../node`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work);
  sync(work, "programs/result", true);
  onMac("rm -rf programs");
  renameSync(work, done);
  return done;
}

/** AIOStreams has no binary release: built from its source as its own Dockerfile does, with the Node it will run on. */
async function aiostreams(nodeDist: string): Promise<string> {
  const c = components.aiostreams;
  // what this function does is part of what the result depends on
  const pins = `${c.sha256} ${components.node.sha256} ${components["better-sqlite3"]?.sha256}`;
  const key = sha(
    Buffer.from(`${pins} ${target} ${aiostreams.toString()} ${macPrograms.toString()} ${sqliteFor.toString()}`),
  ).slice(0, 16);
  const done = join(cache, `aiostreams-${c.version}-${key}`);
  if (existsSync(done)) return done;
  say(`building AIOStreams ${c.version} (a minute or two, kept in the cache)`);
  const src = join(cache, "aiostreams-src");
  const rt = `${done}.part`;
  for (const p of [src, rt]) rmSync(p, { recursive: true, force: true });
  untar(await fetched(c), src, 1);
  const env = { PATH: `${join(nodeDist, "bin")}:${process.env.PATH}`, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", CI: "1" };
  const pnpm = (args: string[], cwd: string) => sh("corepack", ["pnpm", ...args], cwd, env);
  pnpm(["install", "--frozen-lockfile"], src);
  const built = ["core", "server", "frontend", "web", "seanime-extensions"];
  for (const p of built) pnpm(["-F", p, "run", "build"], src);
  mkdirSync(rt, { recursive: true });
  for (const f of [
    "package.json",
    "LICENSE",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "patches",
    "resources",
    "scripts",
  ])
    cpSync(join(src, f), join(rt, f), { recursive: true });
  // what its own release build takes from git; without the file it complains at every start
  writeFileSync(
    join(rt, "resources", "metadata.json"),
    JSON.stringify({ version: c.version, tag: `v${c.version}`, channel: "stable", commitHash: "unknown" }),
  );
  for (const p of [...built, "crypto", "ui"]) {
    mkdirSync(join(rt, "packages", p), { recursive: true });
    cpSync(join(src, "packages", p, "package.json"), join(rt, "packages", p, "package.json"));
  }
  for (const p of built) cpSync(join(src, "packages", p, "dist"), join(rt, "packages", p, "dist"), { recursive: true });
  cpSync(join(src, "packages/server/src/static"), join(rt, "packages/server/dist/static"), { recursive: true });
  // only its loader: without the compiled addon (for usenet, which Loge does not set up) it uses Node's own crypto
  for (const f of ["index.js", "index.d.ts"]) cpSync(join(src, "packages/crypto", f), join(rt, "packages/crypto", f));
  writeFileSync(join(rt, "packages/crypto/build.js"), "");
  if (win) {
    const lock = join(rt, "pnpm-lock.yaml");
    const pruned = withoutAbsent(readFileSync(lock, "utf8"), (p) => existsSync(join(rt, p, "package.json")));
    writeFileSync(lock, pruned.lock);
    say(`AIOStreams for Windows: left out of the install ${pruned.dropped.join(", ") || "nothing"}`);
  }
  pnpm(["install", "--prod", "--frozen-lockfile", ...FOR_TARGET, "--filter", "@aiostreams/server..."], rt);
  const addon = packageIn(rt, "yencode");
  if (win) {
    unlink(rt);
    await sqliteFor(rt);
    // for usenet, which Loge does not set up; src/desktop/aiostreams-windows.ts stands in for it
    rmSync(join(addon, "build"), { recursive: true, force: true });
  } else {
    // the install scripts have built or fetched both addons for the computer this runs on
    if (mac) {
      cpSync(join(macPrograms(addon), "yencode.node"), join(addon, "build/Release/yencode.node"));
      await sqliteFor(rt);
    }
    // what is left of compiling it
    for (const f of readdirSync(join(addon, "build/Release")))
      if (f !== "yencode.node") rmSync(join(addon, "build/Release", f), { recursive: true });
  }
  rmSync(src, { recursive: true, force: true });
  renameSync(rt, done);
  return done;
}

function* walk(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

const MACHO_64 = 0xfeedfacf;
const MACHO_FAT = 0xcafebabe;
/** Why a Mac program would not run: too new a macOS, or a library that only the Mac it was built on has. */
function machoProblems(b: Buffer, dir: string): string[] {
  const bad: string[] = [];
  // more than one architecture in the file: a table, then each as a file of its own
  if (b.readUInt32BE(0) === MACHO_FAT) {
    for (let i = 0; i < b.readUInt32BE(4); i++) {
      const at = 8 + i * 20;
      if (b.readUInt32BE(at) === 0x0100000c)
        return machoProblems(b.subarray(b.readUInt32BE(at + 8), b.readUInt32BE(at + 8) + b.readUInt32BE(at + 12)), dir);
    }
    return ["not for arm64"];
  }
  if (b.readUInt32LE(4) !== 0x0100000c) return ["not for arm64"];
  const [major = 0, minor = 0] = MIN_MACOS.split(".").map(Number);
  let signed = false;
  for (let i = 0, o = 32; i < b.readUInt32LE(16); i++, o += b.readUInt32LE(o + 4)) {
    const cmd = b.readUInt32LE(o);
    // LC_BUILD_VERSION, LC_VERSION_MIN_MACOSX
    const min = cmd === 0x32 ? b.readUInt32LE(o + 12) : cmd === 0x24 ? b.readUInt32LE(o + 8) : 0;
    if (min > (major << 16) + (minor << 8)) bad.push(`needs macOS ${min >> 16}.${(min >> 8) & 255}`);
    if (cmd === 0x1d) signed = true;
    // LC_LOAD_DYLIB, weak, re-exported
    if (cmd === 0xc || cmd === 0x80000018 || cmd === 0x8000001f) {
      const name = o + b.readUInt32LE(o + 8);
      const lib = b.toString("latin1", name, b.indexOf(0, name));
      const own = /^@(?:rpath|loader_path)\/(.+)$/.exec(lib)?.[1];
      if (own ? !existsSync(join(dir, own)) : !/^\/(usr\/lib|System)\//.test(lib)) bad.push(`needs ${lib}`);
    }
  }
  if (!signed) bad.push("has no signature");
  return bad;
}

/** Every program and library must run on MAX_GLIBC or MIN_MACOS, and no link may point out of the bundle. */
function check(dir: string): void {
  const bad: string[] = [];
  const home = realpathSync(dir);
  for (const p of walk(dir)) {
    if (lstatSync(p).isSymbolicLink()) {
      if (!existsSync(p)) bad.push(`${p}: broken link`);
      else if (!realpathSync(p).startsWith(`${home}/`)) bad.push(`${p}: leads out of the bundle`);
      continue;
    }
    if (/musl/.test(p)) continue;
    if (win) {
      bad.push(...windowsProblems(p, p.slice(home.length + 1)).map((x) => `${p}: ${x}`));
      continue;
    }
    const b = readFileSync(p);
    if (mac) {
      const macho = b.length > 32 && (b.readUInt32LE(0) === MACHO_64 || b.readUInt32BE(0) === MACHO_FAT);
      // a Java class file starts like a FAT one, but there is none in here; other systems' prebuilt addons are never loaded
      if (macho && !/darwin-x64/.test(p)) bad.push(...machoProblems(b, join(p, "..")).map((x) => `${p}: ${x}`));
      else if (!macho && /\/build\/Release\/[^/]+\.node$/.test(p)) bad.push(`${p}: not a Mac addon`);
      continue;
    }
    if (b.length < 20 || b.readUInt32BE(0) !== 0x7f454c46 || b.readUInt16LE(18) !== 62) continue; // ELF for x86-64
    for (const m of new Set(b.toString("latin1").match(/GLIBC_2\.\d+/g)))
      if (Number(m.slice(8)) > MAX_GLIBC) bad.push(`${p}: needs ${m}`);
  }
  if (bad.length) throw new Error(`the bundle is not portable:\n  ${bad.join("\n  ")}`);
}

/**
 * The installer folder is %LOCALAPPDATA%\\Programs\\Loge, some 60 characters for a long user name; Windows' old limit is 260.
 * Programs must be for x64 (or .NET's AnyCPU), and no addon of another system may be where Node would load it.
 */
const WIN_PATH_MAX = 190;
function windowsProblems(p: string, rel: string): string[] {
  const bad = rel.length > WIN_PATH_MAX ? [`path longer than ${WIN_PATH_MAX} characters`] : [];
  const b = readFileSync(p);
  const pe = b.length > 64 && b.toString("latin1", 0, 2) === "MZ";
  const machine = pe && b.length > b.readUInt32LE(60) + 6 ? b.readUInt16LE(b.readUInt32LE(60) + 4) : 0;
  // prebuilt addons for other systems and processors, which Node never loads here
  const foreign = /(linux|darwin|android|freebsd|musl|arm64|ia32)/i.test(rel);
  // 0x14c with .NET's IL inside runs as x64; a native 32-bit program would run too, but none is expected
  if (pe && !foreign && machine !== 0x8664 && machine !== 0x14c)
    bad.push(`not for x64 (machine ${machine.toString(16)})`);
  if (/\.node$/.test(p) && !foreign && machine !== 0x8664) bad.push("not a Windows addon");
  if (!pe && b.length > 4 && b.readUInt32BE(0) === 0x7f454c46 && !foreign) bad.push("a Linux program");
  return bad;
}

/** Whose releases this build takes. A key that does not parse must fail here, not on every user's computer. */
function updateSource(text: string): string {
  const s = JSON.parse(text) as Source;
  for (const u of [s.releases, s.list]) safeUrl(u);
  const ids = s.keys.map((k) => publicKey(k).id);
  say(
    ids.length ? `updates: releases signed with ${ids.join(" or ")}` : "updates: no key, so this build looks for none",
  );
  return text;
}

const npmSources = JSON.parse(readFileSync(join(root, "scripts/desktop/npm-sources.json"), "utf8")) as NpmSources;
const noticePath = join(root, "scripts/desktop/notices", `jellyfin-${components.jellyfin.version}.json`);
const notice = existsSync(noticePath) ? (JSON.parse(readFileSync(noticePath, "utf8")) as NoticeFile) : undefined;
const ffmpegNoticePath = join(root, "scripts/desktop/notices", `ffmpeg-${components.ffmpeg.version}.json`);
const releaseFile = (file: string) => `https://github.com/loge-media/loge/releases/download/v${loge}/${file}`;

async function licenses(to: string, nodeDist: string, names: Name[]): Promise<void> {
  mkdirSync(to, { recursive: true });
  if (!notice) throw new Error(`${noticePath} is missing: node scripts/desktop/nuget-notices.ts`);
  // the copyleft packages inside Jellyfin have their source in the release's Jellyfin archive
  const jellyfinSources = components.jellyfin.sources ?? [];
  // the licence and notice texts, each by the hash the notice pins
  const texts: Record<string, string> = {};
  for (const k of notice.targets[target] ?? [])
    for (const f of notice.packages[k]?.files ?? []) {
      if (texts[f.sha256] !== undefined) continue;
      const text = f.archive
        ? execFileSync("unzip", ["-p", await fetched({ url: f.url, sha256: f.archive.sha256 }), f.name], {
            encoding: "utf8",
            maxBuffer: 1 << 26,
          })
        : readFileSync(await fetched({ url: f.url, sha256: f.sha256 }), "utf8");
      if (sha(Buffer.from(text)) !== f.sha256) throw new Error(`${k}: ${f.name} is not the text the notice pins`);
      texts[f.sha256] = text;
    }
  writeFileSync(
    join(to, "jellyfin-nuget.md"),
    noticeMarkdown(
      notice,
      target,
      (pkg) =>
        jellyfinSources.some((s) => "package" in s && s.package === pkg)
          ? archiveName("jellyfin", components.jellyfin.version)
          : undefined,
      texts,
    ),
  );
  if (!existsSync(ffmpegNoticePath))
    throw new Error(`${ffmpegNoticePath} is missing: node scripts/desktop/ffmpeg-notices.ts`);
  const libraries = JSON.parse(readFileSync(ffmpegNoticePath, "utf8")) as LibraryNotices;
  const libraryTexts: Record<string, string> = {};
  for (const h of textsFor(libraries, target))
    libraryTexts[h] = readFileSync(await fetched({ url: libraries.texts[h] ?? "", sha256: h }), "utf8");
  writeFileSync(
    join(to, "ffmpeg-libraries.md"),
    libraryMarkdown(libraries, target, libraryTexts, archiveName("ffmpeg", components.ffmpeg.version)),
  );
  // what the browser gets: written by the two web builds from what is in them
  for (const [ui, name] of [
    ["web", "panel"],
    ["player", "player"],
  ] as const)
    cpSync(join(to, "..", "app", ui, "dist", "licenses.txt"), join(to, `web-${name}.txt`));
  const npmPackages = installedIn(join(to, "..", "app"));
  const npmBad = noticeProblems(npmPackages);
  if (npmBad.length) throw new Error(`npm packages of the app:\n  ${npmBad.join("\n  ")}`);
  writeFileSync(
    join(to, "npm-packages.txt"),
    noticeText(
      "Loge Desktop: the npm packages in app/node_modules",
      "Each under its own licence. Written by the build from what is installed there.",
      npmPackages,
    ),
  );
  cpSync(join(root, "LICENSE"), join(to, "loge.txt"));
  cpSync(join(nodeDist, "LICENSE"), join(to, "node.txt"));
  const rows: string[] = [];
  for (const n of names) {
    const c = components[n];
    if (c.licenseText) cpSync(await fetched(c.licenseText), join(to, `${n}.txt`));
    // in the package itself
    if (n === "webview2")
      sh("unzip", ["-qjo", await fetched(c), "LICENSE.txt", "NOTICE.txt", "-d", join(to, "webview2")]);
    if (n === "better-sqlite3")
      cpSync(join(packageIn(join(to, "..", "runtime", "aiostreams"), n), "LICENSE"), join(to, `${n}.txt`));
    if (n === "icu") writeFileSync(join(to, "icu.txt"), execFileSync("unzip", ["-p", await fetched(c), "LICENSE"]));
    const archive = COPYLEFT.test(c.license) ? archiveName(n, c.version) : "";
    rows.push(`| ${n} | ${c.version} | ${c.license} | ${c.source}${archive ? `; all of it: ${archive}` : ""} |`);
  }
  const npm = Object.entries(npmSources).map(
    ([id, x]) => `| ${id} (npm, in app/node_modules) | ${x.license} | ${archiveName(...npmId(id))} |`,
  );
  writeFileSync(
    join(to, "README.md"),
    `# Loge Desktop ${loge}: what is in it

Loge itself is AGPL-3.0-only (loge.txt), source: https://github.com/loge-media/loge
It starts the programs below as separate processes. They are unmodified, except that a sign-in page
(loge-signin.html, loge-signin.js) lies next to Jellyfin's web files. The npm packages of Loge and AIOStreams carry
their licences in their own folders (app/node_modules, runtime/aiostreams/node_modules).

| Part | Licences and notices |
|---|---|
| Loge's web pages: libraries and fonts | web-panel.txt, web-player.txt |
| Loge's npm packages | npm-packages.txt |
| Jellyfin's NuGet packages | jellyfin-nuget.md |
| The libraries inside ffmpeg | ffmpeg-libraries.md |
| Each component below | the file of its name here; AIOStreams: runtime/aiostreams/LICENSE |

| Component | Version | Licence | Source |
|---|---|---|---|
${rows.join("\n")}

The source of every component above under the GPL, AGPL, LGPL or MPL is attached to the release this package belongs
to, as the files named in the table: ${releaseFile("")} followed by the name (for example
${releaseFile(archiveName("jellyfin", components.jellyfin.version))}). Each holds the exact version shipped here, with
the libraries its build linked in and the packages inside it under such a licence, and a SOURCES.md that says where
each part comes from.

| npm package | Licence | Source |
|---|---|---|
${npm.join("\n")}
`,
  );
}

function deb(dir: string): string {
  const version = packageVersion(loge);
  const pkg = join(out, "deb");
  rmSync(pkg, { recursive: true, force: true });
  const at = (...p: string[]) => {
    const path = join(pkg, ...p);
    mkdirSync(join(path, ".."), { recursive: true });
    return path;
  };
  mkdirSync(join(pkg, "opt"), { recursive: true });
  // hard links: the folder is most of a gigabyte
  sh("cp", ["-al", dir, join(pkg, "opt", "loge-desktop")]);
  mkdirSync(join(pkg, "usr", "bin"), { recursive: true });
  symlinkSync("/opt/loge-desktop/loge-desktop", join(pkg, "usr", "bin", "loge-desktop"));
  cpSync(join(files, "loge-desktop.desktop"), at("usr/share/applications/loge-desktop.desktop"));
  cpSync(join(root, "web/public/favicon.svg"), at("usr/share/icons/hicolor/scalable/apps/loge-desktop.svg"));
  cpSync(join(dir, "licenses/README.md"), at("usr/share/doc/loge-desktop/copyright"));
  const policy = "io.github.loge-media.desktop.policy";
  cpSync(join(files, policy), at("usr/share/polkit-1/actions", policy));
  for (const script of ["prerm", "postrm"]) {
    cpSync(join(files, script), at("DEBIAN", script));
    chmodSync(at("DEBIAN", script), 0o755);
  }
  sh("chmod", ["-R", "u=rwX,go=rX", join(pkg, "usr", "share")]);
  const kb = execFileSync("du", ["-sk", pkg], { encoding: "utf8" }).split("\t")[0];
  writeFileSync(
    at("DEBIAN/control"),
    `Package: loge-desktop
Version: ${version}
Architecture: amd64
Maintainer: Loge <loge@loge.invalid>
Installed-Size: ${kb}
Depends: libc6 (>= 2.${MAX_GLIBC}), libstdc++6, libgcc-s1, libssl3 | libssl3t64, libfontconfig1, ca-certificates, xdg-utils
Recommends: libnotify-bin, pkexec | policykit-1
Section: video
Priority: optional
Homepage: https://github.com/loge-media/loge
Description: Stream films and series on this computer
 Loge Desktop runs Jellyfin and AIOStreams for one person on one computer. Nothing is
 reachable from the network. Settings and data stay in the user's home folder.
`,
  );
  const to = join(out, buildName("linux-x64", loge));
  sh("dpkg-deb", ["--root-owner-group", "-Zzstd", "-z9", "--build", pkg, to]);
  rmSync(pkg, { recursive: true, force: true });
  return to;
}

/** Loge.app around the folder `content` (its Contents/Resources). */
function appBundle(app: string, content: string, main: string): void {
  const contents = join(app, "Contents");
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  renameSync(content, join(contents, "Resources"));
  cpSync(join(files, "loge.icns"), join(contents, "Resources", "Loge.icns"));
  cpSync(main, join(contents, "MacOS", "Loge"));
  const plist = {
    CFBundleName: "Loge",
    CFBundleIdentifier: "io.github.loge-media.desktop",
    CFBundleExecutable: "Loge",
    CFBundleIconFile: "Loge",
    CFBundlePackageType: "APPL",
    CFBundleInfoDictionaryVersion: "6.0",
    CFBundleShortVersionString: loge,
    CFBundleVersion: loge,
    LSMinimumSystemVersion: MIN_MACOS,
    LSApplicationCategoryType: "public.app-category.entertainment",
    NSHumanReadableCopyright: "AGPL-3.0-only; the programs in it have their own licences (Contents/Resources/licenses)",
  };
  writeFileSync(
    join(contents, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${Object.entries(plist)
  .map(([k, v]) => `<key>${k}</key><string>${v}</string>`)
  .join("\n")}
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
<key>LSArchitecturePriority</key><array><string>arm64</string></array>
</dict></plist>
`,
  );
}

/**
 * Signed "ad hoc": enough for macOS to run it, but nobody vouches for it, so a downloaded one must be allowed in the
 * system settings. A Developer ID signature needs every program in it signed again with the hardened runtime.
 */
function dmg(app: string): string {
  const name = buildName("macos-arm64", loge);
  // the large parts come from their makers and not over ssh; sync() then puts right whatever differs
  onMac(`r=image/Loge.app/Contents/Resources/runtime
if ! [ -d "$r" ]; then
  mkdir -p "$r/jellyfin-server" "$r/ffmpeg"
  ${unpack(components.jellyfin)} -C "$r/jellyfin-server" --strip-components=1
  ${unpack(components.ffmpeg)} -C "$r/ffmpeg"
  ${unpack(components.node)} -C "$r" --strip-components=2 '*/bin/node'
fi`);
  sync(app, "image/Loge.app");
  say("signing and packing on the Mac");
  return onMac(`codesign --force --sign - image/Loge.app && codesign --verify --strict image/Loge.app
ln -sfn /Applications image/Applications
rm -f '${name}' && hdiutil create -quiet -volname Loge -srcfolder image -format ULMO '${name}'
echo "$PWD/${name}"`).trim();
}

/** Where Windows works, seen from the home folder over ssh. */
const WIN_DIR = "AppData/Local/loge-desktop-build";
/** PowerShell on the Windows behind --windows, the script on its input. */
function onWindows(script: string): string {
  const ssh = ["-o", "BatchMode=yes", values.windows as string, "powershell -NoProfile -NonInteractive -Command -"];
  return execFileSync("ssh", ssh, { input: script, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}
const WIN_WORK = "$env:LOCALAPPDATA\\loge-desktop-build\\programs";

/** The two programs compiled elsewhere (--windows-programs), next to what the folder needs besides them. */
const WIN_PROGRAMS = ["Loge.exe", "loge-helper.exe"];

/**
 * Loge.exe (the window) and loge-helper.exe, compiled by Windows' own C# compiler (files/windows/compile.ps1); kept in
 * the cache. With --windows-programs they come from that folder and are not cached: the key cannot vouch for them.
 */
async function windowsPrograms(): Promise<string> {
  const src = join(files, "windows");
  const wv = components.webview2;
  const sources = readdirSync(src).sort();
  const text = sources.map((f) => sha(readFileSync(join(src, f)))).join(" ");
  const key = sha(Buffer.from(`${wv.sha256} ${text} ${windowsPrograms.toString()}`)).slice(0, 16);
  const given = values["windows-programs"];
  const done = given ? join(out, "windows-programs.staged") : join(cache, `windows-programs-${key}`);
  if (!given && existsSync(done)) return done;
  const work = given ? done : join(cache, "windows-programs.part");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  for (const f of sources) cpSync(join(src, f), join(work, f));
  const dlls = ["lib/net462/Microsoft.Web.WebView2.Core.dll", "lib/net462/Microsoft.Web.WebView2.WinForms.dll"];
  sh("unzip", ["-qjo", await fetched(wv), ...dlls, "runtimes/win-x64/native/WebView2Loader.dll", "-d", work]);
  if (given) {
    for (const f of WIN_PROGRAMS) {
      const b = readFileSync(join(given, f));
      if (b.toString("latin1", 0, 2) !== "MZ") throw new Error(`${join(given, f)}: not a Windows program`);
      cpSync(join(given, f), join(work, f));
    }
    say(`the window and the helper from ${given}`);
    return work;
  }
  say("compiling the window and the helper on Windows");
  onWindows(
    `$d = "${WIN_WORK}"; if (Test-Path $d) { Remove-Item -Recurse -Force $d }; New-Item -ItemType Directory $d | Out-Null`,
  );
  sh("scp", [
    "-q",
    "-o",
    "BatchMode=yes",
    ...readdirSync(work).map((f) => join(work, f)),
    `${values.windows}:${WIN_DIR}/programs/`,
  ]);
  // the same script as CI's Windows job runs (scripts/desktop/windows-programs.ps1)
  const compiled = onWindows(`cd "${WIN_WORK}"\n${readFileSync(join(src, "compile.ps1"), "utf8")}`);
  if (!compiled.includes("compiled")) throw new Error(`csc: ${compiled}`);
  for (const f of WIN_PROGRAMS)
    sh("scp", ["-q", "-o", "BatchMode=yes", `${values.windows}:${WIN_DIR}/programs/${f}`, join(work, f)]);
  onWindows(`Remove-Item -Recurse -Force "${WIN_WORK}"`);
  renameSync(work, done);
  return done;
}

/** The window and what it needs next to the app folder; the helper in the runtime folder (src/desktop/proc-windows.ts). */
function windowsApp(dir: string, programs: string): void {
  for (const f of [
    "Loge.exe",
    "Loge.exe.config",
    "Microsoft.Web.WebView2.Core.dll",
    "Microsoft.Web.WebView2.WinForms.dll",
    "WebView2Loader.dll",
    "loge-desktop.cmd",
  ])
    cpSync(join(programs, f), join(dir, f));
  cpSync(join(programs, "loge-helper.exe"), join(dir, "runtime", "loge-helper.exe"));
}

/** A per-user installer: no administrator, no UAC prompt; %LOCALAPPDATA%\Programs\Loge, start menu, uninstall entry. */
function installer(dir: string): string {
  const to = join(out, buildName("windows-x64", loge));
  const kb = execFileSync("du", ["-sk", dir], { encoding: "utf8" }).split("\t")[0];
  sh("makensis", [
    "-V2",
    "-INPUTCHARSET",
    "UTF8",
    `-DVERSION=${loge}`,
    `-DSOURCE=${dir}`,
    `-DOUTFILE=${to}`,
    `-DSIZE_KB=${kb}`,
    `-DICON=${join(files, "windows", "loge.ico")}`,
    join(files, "windows", "installer.nsi"),
  ]);
  return to;
}

async function main(): Promise<void> {
  // the package's folders are for everybody to read, whatever the shell's umask is
  process.umask(0o022);
  const names = (Object.keys(components) as Name[]).filter((n) => n !== "gelato" || !values["without-gelato"]);
  const [node, jellyfin, ffmpeg] = await Promise.all(
    [components.node, components.jellyfin, components.ffmpeg].map(fetched),
  );
  const dir = mac ? join(out, "macos", "content") : win ? join(out, "windows", "Loge") : join(out, "loge-desktop");
  const runtime = join(dir, "runtime");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(runtime, { recursive: true });

  // unpacked anew each time, so that what ships comes from the archive with the pinned hash
  const nodeDist = join(cache, "node");
  const hostNode = join(cache, "node-host");
  for (const [archive, to] of [
    [node as string, nodeDist],
    [await fetched((all[HOST] as Record<Name, Component>).node), hostNode],
  ] as const) {
    rmSync(to, { recursive: true, force: true });
    untar(archive, to, 1);
  }
  const aio = await aiostreams(hostNode);

  say("runtime: node, jellyfin, ffmpeg, aiostreams");
  if (win) sh("cp", ["-p", join(nodeDist, "node.exe"), join(runtime, "node.exe")]);
  else sh("cp", ["-p", join(nodeDist, "bin", "node"), join(runtime, "node")]);
  // Not "jellyfin": codesign takes a folder named like the program in it for a bundle, and its signature is then invalid
  // at that place, however good the file is.
  untar(jellyfin as string, join(runtime, "jellyfin-server"), 1);
  // the NuGet notice must be of exactly these packages
  const drift = noticeDrift(
    readFileSync(join(runtime, "jellyfin-server", "jellyfin.deps.json"), "utf8"),
    notice,
    target,
  );
  if (drift.length) throw new Error(`Jellyfin's NuGet notice is out of date:\n${drift.join("\n")}`);
  // Jellyfin for Windows comes with an ffmpeg of its own; the pinned one is the same for every system
  for (const f of ["ffmpeg.exe", "ffprobe.exe"]) rmSync(join(runtime, "jellyfin-server", f), { force: true });
  untar(ffmpeg as string, join(runtime, "ffmpeg"), 0);
  if (components.icu)
    sh("unzip", [
      "-qjo",
      await fetched(components.icu),
      "runtimes/linux-x64/native/*",
      "-d",
      join(runtime, "jellyfin-server"),
    ]);
  sh("cp", ["-a", aio, join(runtime, "aiostreams")]);
  // its own source is in source-aiostreams; what it installed from npm is not
  const aioCopyleft = npmProblems(join(runtime, "aiostreams"), {});
  if (aioCopyleft.length) throw new Error(aioCopyleft.join("\n"));
  for (const [name, text] of Object.entries(signinFiles))
    writeFileSync(join(runtime, "jellyfin-server", "jellyfin-web", name), text);
  if (names.includes("gelato")) sh("unzip", ["-qjo", await fetched(components.gelato), "-d", join(runtime, "gelato")]);

  say("app: panel, player and server");
  const env = { PATH: `${join(hostNode, "bin")}:${process.env.PATH}`, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", CI: "1" };
  const source = sourceAddress(process.env, (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim(),
  );
  say(source ? `the pages link to ${source}` : "the pages link to the repository: this is in no published commit");
  for (const s of ["build:web", "build:player"])
    sh("corepack", ["pnpm", "run", s], root, { ...env, VITE_LOGE_SOURCE: source });
  const app = join(dir, "app");
  for (const ui of ["web", "player"]) mkdirSync(join(app, ui), { recursive: true });
  for (const f of ["package.json", "pnpm-lock.yaml", "versions.json", "src"])
    cpSync(join(root, f), join(app, f), { recursive: true });
  if (values["as-version"]) writeFileSync(join(app, "versions.json"), `${JSON.stringify(pins, null, 2)}\n`);
  writeFileSync(join(app, "update.json"), updateSource(readFileSync(values.update, "utf8")));
  for (const ui of ["web", "player"]) cpSync(join(root, ui, "dist"), join(app, ui, "dist"), { recursive: true });
  sh("corepack", ["pnpm", "install", "--prod", "--frozen-lockfile", "--ignore-workspace", ...FOR_TARGET], app, env);
  if (win) unlink(app);
  const copyleft = npmProblems(app, npmSources);
  if (copyleft.length) throw new Error(copyleft.join("\n"));
  // tells a running Loge from another package of the same version (src/desktop/paths.ts)
  writeFileSync(join(app, "build-id"), `${new Date().toISOString()} ${randomUUID()}\n`);

  if (!mac && !win) {
    cpSync(join(files, "loge-desktop"), join(dir, "loge-desktop"));
    chmodSync(join(dir, "loge-desktop"), 0o755);
    cpSync(join(files, "loge-desktop-root"), join(dir, "loge-desktop-root"));
    chmodSync(join(dir, "loge-desktop-root"), 0o755);
  }
  // what the window shows while Loge starts; the Mac's goes to Contents/Resources with the rest
  if (mac || win) cpSync(join(files, "splash.html"), join(dir, "splash.html"));
  if (win) {
    windowsApp(dir, await windowsPrograms());
    writeFileSync(join(dir, "version"), `${loge}\n`);
  }
  await licenses(join(dir, "licenses"), nodeDist, names);
  const unlicensed = licenceProblems(dir, names, npmSources);
  if (unlicensed.length) throw new Error(`licences of the package:\n  ${unlicensed.join("\n  ")}`);
  // for every user of the computer to read, whatever the umask of the build was
  sh("chmod", ["-R", "u+rwX,go+rX,go-w", dir]);

  say("checking portability");
  check(dir);
  let result = dir;
  if (mac) {
    result = join(out, "macos", "Loge.app");
    rmSync(result, { recursive: true, force: true });
    appBundle(result, dir, join(macPrograms(packageIn(aio, "yencode")), "Loge"));
  }
  say(`ready: ${result}`);
  if (!values["no-package"])
    say(`ready: ${mac ? `${values.mac ?? "here"}: ${dmg(result)}` : win ? installer(dir) : deb(dir)}`);
}

await main();
