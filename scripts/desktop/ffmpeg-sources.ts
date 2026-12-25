// Writes the sources of the pinned jellyfin-ffmpeg into scripts/desktop/components.json (ffmpeg's "sources", per
// target): its own tag, and every library its portable build links in, as the tag's build recipe pins them. For a new
// ffmpeg version: change url, sha256 and version in components.json, then
//
//   node scripts/desktop/ffmpeg-sources.ts
//
// and read the diff. The recipe differs per platform (jellyfin-ffmpeg's .github/workflows/_meta_*portable.yaml):
// Linux builds with builder/ (scripts.d, in a container), the Mac with builder/buildmac.sh (images/macos and the
// top-level scripts.d), Windows with msys2/build.sh (msys2/PKGBUILD). Which scripts.d apply is decided by each
// script's ffbuild_enabled, run here with bash for the target, as the build does. That runs the tag's scripts: they
// only set variables and define functions at the top, and are what built the ffmpeg Loge ships.
//
// A tarball is pinned by SHA-256, a git checkout by its commit (a tag is resolved to one), Subversion by revision.
// scripts/release/sources.ts fetches them for a release.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Source } from "../release/sources.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const file = join(root, "scripts/desktop/components.json");
const cache = join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? tmpdir(), ".cache"), "loge-sources");

// what jellyfin-ffmpeg's scripts call a target, by Loge's
const BUILDER: Record<string, string | undefined> = { "linux-x64": "linux64", "macos-arm64": "macarm64" };

// Upstream's 25-fftw3f.sh fetches "$SCRIPT_COMMIT_PINNED", which nothing sets: git then fetches the default branch as
// it was when the build ran. For 8.1.3-2 (built 2026-11-03) that was this commit; the binary says fftw-3.3.11.
const UNPINNED: Record<string, Record<string, { commit: string; note: string }>> = {
  "8.1.3-2": {
    "https://github.com/FFTW/fftw3.git": {
      commit: "a7b679c528330cf6258253d6dcf5ec90552e6c93",
      note: "the recipe fetches the default branch; this was its head when the release was built (2026-11-03)",
    },
  },
};

// Submodules a recipe checks out that none of the build compiles: left out of the source, with why
const UNBUILT_SUBMODULES: Record<string, string> = {
  "https://github.com/openssl/openssl.git":
    "its submodules (test suites, fuzzing corpora, the QUIC test server, providers) are left out: the recipe configures openssl with no-tests and builds none of them",
};

// Repositories of which the build takes a part only: that part is the source (AMF: its headers, 50-amf.sh and the
// amf-headers PKGBUILD copy amf/public/include and nothing else)
const PARTS: Record<string, string[]> = {
  "https://github.com/GPUOpen-LibrariesAndSDKs/AMF.git": ["amf/public/include", "LICENSE.txt"],
};

function sh(cmd: string, args: string[], cwd?: string): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 120_000,
  }).trim();
}

async function download(url: string): Promise<string> {
  mkdirSync(cache, { recursive: true });
  const to = join(cache, createHash("sha256").update(url).digest("hex").slice(0, 16));
  if (existsSync(to)) return to;
  for (let i = 0; ; i++) {
    console.error(`  ${url}`);
    const r = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(300_000),
      headers: { "user-agent": "loge-sources" },
    });
    if (r.ok) {
      writeFileSync(to, Buffer.from(await r.arrayBuffer()));
      return to;
    }
    if (i === 2) throw new Error(`${url}: HTTP ${r.status}`);
    await new Promise((ok) => setTimeout(ok, 2000 * (i + 1)));
  }
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

async function archive(name: string, url: string, sum?: string): Promise<Extract<Source, { url: string }>> {
  const path = await download(url);
  const got = sha256(path);
  if (sum && sum !== got) throw new Error(`${name}: ${url} has SHA-256 ${got}, the recipe says ${sum}`);
  return { name, url, sha256: got, size: statSync(path).size };
}

/** A tag or branch → its commit; a commit stays. */
function commitOf(repo: string, ref: string): string {
  if (/^[0-9a-f]{40}$/.test(ref)) return ref;
  const out = sh("git", ["ls-remote", repo, `refs/tags/${ref}^{}`, `refs/tags/${ref}`]);
  const lines = out.split("\n").filter(Boolean);
  // the peeled line (^{}) of an annotated tag is the commit
  const line = lines.find((l) => l.endsWith("^{}")) ?? lines[0];
  const commit = line?.split("\t")[0];
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${repo}: no tag ${ref}`);
  return commit;
}

const nameOf = (repo: string) => basename(repo).replace(/\.git$/, "");

// the scripts.d that build into this target, with what they fetch
const EVAL = String.raw`
B="$1"; T="$2"
cd "$B" || exit 1
show() {
  ( TARGET="$T"; VARIANT=gpl; ADDINS=(); ADDINS_STR=""; SELF="$1"
    source "$1" >/dev/null 2>&1
    ffbuild_enabled >/dev/null 2>&1 || exit 0
    [ -n "$SCRIPT_SKIP" ] && exit 0
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$SCRIPT_REPO" "$SCRIPT_COMMIT" "$SCRIPT_REPO2" "$SCRIPT_COMMIT2" "$SCRIPT_REV" )
}
if [[ $T == mac* ]]; then
  for s in scripts.d/*.sh; do show "$s"; done
else
  for s in scripts.d/??-*; do
    if [[ -f $s ]]; then show "$s"; else for x in "$s"/??-*; do show "$x"; done; fi
  done
fi
`;

function builder(dir: string, target: string, version: string): Source[] {
  const r = spawnSync("bash", ["-c", EVAL, "eval", join(dir, "builder"), target], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`builder/scripts.d for ${target}: ${r.stderr}`);
  const out: Source[] = [];
  for (const line of r.stdout.split("\n").filter(Boolean)) {
    const [script = "", repo, commit, repo2, commit2, rev] = line.split("\t");
    const body = readFileSync(join(dir, "builder", script), "utf8");
    const step = body.slice(body.indexOf("ffbuild_dockerbuild"));
    const unbuilt = repo ? UNBUILT_SUBMODULES[repo] : undefined;
    const extra = {
      ...(/git submodule update/.test(step) && !unbuilt ? { submodules: true as const } : {}),
      ...(unbuilt ? { note: unbuilt } : {}),
      ...(/git-sync-deps/.test(step) ? { deps: "git-sync-deps" as const } : {}),
    };
    if (rev) {
      out.push({ name: nameOf(repo ?? ""), svn: repo ?? "", rev: Number(rev) });
      continue;
    }
    if (!repo) throw new Error(`${script}: fetches nothing this script knows`);
    const fixed = UNPINNED[version]?.[repo];
    if (/SCRIPT_COMMIT_PINNED/.test(step) && !fixed) throw new Error(`${script}: unpinned, and no commit for it here`);
    out.push({
      name: nameOf(repo),
      git: repo,
      commit: fixed?.commit ?? commitOf(repo, commit ?? ""),
      ...extra,
      ...(PARTS[repo] ? { paths: PARTS[repo] } : {}),
      ...(fixed ? { note: fixed.note } : {}),
    });
    if (repo2) out.push({ name: nameOf(repo2), git: repo2, commit: commitOf(repo2, commit2 ?? "") });
  }
  return out;
}

/** builder/images/macos: what buildmac.sh builds before scripts.d (00-dep only installs build tools with brew). */
async function macBase(dir: string): Promise<Source[]> {
  const out: Source[] = [];
  const base = join(dir, "builder/images/macos");
  for (const f of readdirSync(base)
    .filter((f) => f.endsWith(".sh"))
    .sort()) {
    const body = readFileSync(join(base, f), "utf8");
    if (f.startsWith("00-")) continue;
    const wget = /wget (https:\/\/\S+)/.exec(body)?.[1];
    const clone = /git clone (https:\/\/\S+)/.exec(body)?.[1];
    const checkout = /git checkout (\S+)/.exec(body)?.[1];
    if (wget) out.push(await archive(f.replace(/^\d+-|\.sh$/g, ""), wget));
    else if (clone && checkout) out.push({ name: nameOf(clone), git: clone, commit: commitOf(clone, checkout) });
    else throw new Error(`images/macos/${f}: fetches nothing this script knows`);
  }
  return out;
}

const PKGBUILD = String.raw`
cd "$1" || exit 1
MINGW_PACKAGE_PREFIX=mingw-w64-clang-x86_64 CARCH=x86_64 MINGW_PREFIX=/clang64 MINGW_ARCH=clang64
source ./PKGBUILD >/dev/null 2>&1
for i in "${"$"}{!source[@]}"; do printf '%s\t%s\n' "${"$"}{source[$i]}" "${"$"}{sha256sums[$i]}"; done
`;

/** A GitHub or GitLab archive URL: its repository and the ref it is of. */
function forge(url: string): { repo: string; ref: string } | undefined {
  const gh =
    /^https:\/\/github\.com\/([^/]+\/[^/]+)\/archive\/(?:refs\/tags\/)?(.+?)(?:\/[^/]+)?\.(?:tar\.gz|zip)$/.exec(url);
  if (gh) return { repo: `https://github.com/${gh[1]}.git`, ref: gh[2] ?? "" };
  const gl = /^(https:\/\/gitlab\.com\/.+?)\/-\/archive\/([^/]+)\//.exec(url);
  if (gl) return { repo: `${gl[1]}.git`, ref: gl[2] ?? "" };
  return undefined;
}

/** msys2/PKGBUILD: one folder per library, each with its sources and their sums. */
async function msys2(dir: string): Promise<Source[]> {
  const out: Source[] = [];
  const base = join(dir, "msys2/PKGBUILD");
  for (const pkg of readdirSync(base).sort()) {
    const r = spawnSync("bash", ["-c", PKGBUILD, "pkgbuild", join(base, pkg)], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`${pkg}: ${r.stderr}`);
    const body = readFileSync(join(base, pkg, "PKGBUILD"), "utf8");
    const step = body.slice(body.search(/^(prepare|build)\(\)/m));
    for (const line of r.stdout.split("\n").filter(Boolean)) {
      const [entry = "", sum] = line.split("\t");
      const spec = entry.includes("::") ? entry.slice(entry.indexOf("::") + 2) : entry;
      if (!/^(git\+)?https?:/.test(spec)) continue; // a patch or file of the recipe: in jellyfin-ffmpeg's own tag
      if (/\.(sig|asc)$/.test(spec)) continue;
      if (spec.startsWith("git+")) {
        const [repo = "", frag = ""] = spec.slice(4).split("#");
        const ref = /^(?:commit|tag)=(.+)$/.exec(frag)?.[1];
        if (!ref) throw new Error(`${pkg}: ${spec} names no commit or tag`);
        out.push({
          name: nameOf(repo),
          git: repo,
          commit: commitOf(repo, ref),
          ...(/git submodule update/.test(step) ? { submodules: true as const } : {}),
          ...(/git-sync-deps/.test(step) ? { deps: "git-sync-deps" as const } : {}),
        });
      } else if ((!sum || sum === "SKIP") && forge(spec)) {
        // a forge's archive without a sum in the recipe: its bytes may change, its tag's commit does not
        const { repo, ref } = forge(spec) as { repo: string; ref: string };
        out.push({
          name: nameOf(repo),
          git: repo,
          commit: commitOf(repo, ref),
          ...(PARTS[repo] ? { paths: PARTS[repo] } : {}),
        });
      } else {
        const f = forge(spec);
        const name = f
          ? `${nameOf(f.repo)}-${f.ref}`
          : basename(new URL(spec).pathname).replace(/\.(tar\.(gz|xz|bz2)|tgz|zip)$/, "");
        out.push(await archive(name, spec, sum && sum !== "SKIP" ? sum : undefined));
      }
    }
  }
  return out;
}

async function main() {
  const all = JSON.parse(readFileSync(file, "utf8")) as Record<
    string,
    Record<string, { version: string } & Record<string, unknown>>
  >;
  const versions = new Set(Object.values(all).map((t) => t.ffmpeg?.version));
  if (versions.size !== 1) throw new Error(`ffmpeg has several versions: ${[...versions].join(", ")}`);
  const [version = ""] = versions;
  const tag = await archive(
    "jellyfin-ffmpeg",
    `https://github.com/jellyfin/jellyfin-ffmpeg/archive/refs/tags/v${version}.tar.gz`,
  );
  const dir = mkdtempSync(join(tmpdir(), "ffmpeg-sources-"));
  sh("tar", ["-xzf", await download(tag.url), "-C", dir, "--strip-components=1", "--no-same-owner"]);
  for (const [target, comps] of Object.entries(all)) {
    const ffmpeg = comps.ffmpeg;
    if (!ffmpeg) continue;
    const libs =
      target === "windows-x64"
        ? await msys2(dir)
        : [...(target === "macos-arm64" ? await macBase(dir) : []), ...builder(dir, BUILDER[target] ?? "", version)];
    // the same checkout for two scripts (Vulkan's headers for the loader too) is one source
    const seen = new Set<string>();
    const unique = libs.filter((s) => {
      const key = "git" in s ? `${s.git}@${s.commit}` : JSON.stringify(s);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    ffmpeg.sources = [tag, ...unique];
    console.log(`${target}: ${unique.length} libraries`);
  }
  writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`);
}

await main();
