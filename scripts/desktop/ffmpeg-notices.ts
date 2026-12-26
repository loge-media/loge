// The licence and notice texts of the libraries inside the pinned jellyfin-ffmpeg, per target, checked in as
// scripts/desktop/notices/ffmpeg-<version>.json. For a new ffmpeg version, after ffmpeg-sources.ts:
//
//   node scripts/desktop/ffmpeg-notices.ts
//
// It fetches every source that components.json pins for ffmpeg (the pins are checked), takes the licence files out of
// them as LIBRARIES below says, and keeps where each text can be had and its SHA-256. The texts name third parties, so
// they are not checked in: the build fetches them and checks the hash, as with Jellyfin's NuGet packages. A library that
// is not in LIBRARIES stops it: read its licence, then add it. test/desktop-sources.test.ts checks the result offline.
// Needs git and tar; the sources (about 400 MB) stay in ~/.cache/loge-sources/ffmpeg.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Components, fetchSource, type Source } from "../release/sources.ts";
import { type LibraryNotices, leadingComment, sourceKey } from "./library-notices.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cache = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "loge-sources", "ffmpeg");

interface Library {
  license: string;
  /** Files of the source, besides or instead of those at its top. */
  files?: string[];
  /** The top's licence files are not of this library, or not all: only `files`. */
  only?: true;
  /** No licence file in the source: the comment at the top of this one has the terms. */
  comment?: string;
  /** Not compiled in: headers whose declarations are used, or only for building. */
  part?: "headers" | "build";
}
const x11: Library = { license: "MIT and similar (X11)" };

/** By the source's name without its version. Licences as their files say them, read 2026-12-26. */
const LIBRARIES: Record<string, Library> = {
  "jellyfin-ffmpeg": {
    license: "GPL-3.0-or-later (this build)",
    files: ["LICENSE.md", "COPYING.LGPLv2.1"],
    only: true,
  },
  AMF: { license: "MIT", part: "headers" },
  Ne10: { license: "BSD-3-Clause" },
  "OpenCL-Headers": { license: "Apache-2.0", part: "headers" },
  "OpenCL-ICD-Loader": { license: "Apache-2.0" },
  "SPIRV-Cross": { license: "Apache-2.0 OR MIT" },
  "SPIRV-Headers": { license: "MIT", part: "headers" },
  "SVT-AV1": {
    license: "BSD-3-Clause-Clear, BSD-2-Clause and others, with a patent licence",
    files: ["third_party/fastfeat/LICENSE", "third_party/safestringlib/LICENSE", "PATENTS.md"],
  },
  "Vulkan-Headers": {
    license: "Apache-2.0 OR MIT",
    files: ["LICENSES/Apache-2.0.txt", "LICENSES/MIT.txt"],
    part: "headers",
  },
  "Vulkan-Shim-Loader": { license: "MIT" },
  brotli: { license: "MIT" },
  bzip2: { license: "bzip2-1.0.6" },
  chromaprint: {
    license: "LGPL-2.1-or-later (its own code MIT)",
    files: ["src/3rdparty/kissfft/COPYING", "src/3rdparty/kissfft/LICENSES/BSD-3-Clause"],
  },
  dav1d: { license: "BSD-2-Clause, with a patent licence", files: ["doc/PATENTS"] },
  drm: { license: "MIT", comment: "xf86drm.h" },
  "fdk-aac-stripped": { license: "FDK-AAC", files: ["NOTICE"] },
  fftw: { license: "GPL-2.0-or-later" },
  fontconfig: { license: "MIT and similar (HPND)" },
  freetype: { license: "FTL OR GPL-2.0-only", files: ["docs/FTL.TXT"] },
  fribidi: { license: "LGPL-2.1-or-later" },
  gettext: { license: "LGPL-2.1-or-later (libintl)", files: ["gettext-runtime/intl/COPYING.LIB"], only: true },
  gmp: { license: "LGPL-3.0-or-later OR GPL-2.0-or-later", files: ["COPYING.LESSERv3"], only: true },
  gnulib: { license: "LGPL and GPL, per file", files: ["COPYING", "doc/COPYING.LESSERv2"], only: true, part: "build" },
  harfbuzz: { license: "MIT-Modern-Variant", files: ["src/ms-use/COPYING"] },
  lame: { license: "LGPL-2.0-or-later" },
  libass: { license: "ISC" },
  libbluray: { license: "LGPL-2.1-or-later" },
  libglvnd: { license: "MIT", comment: "src/GLX/libglx.c", files: ["src/util/uthash/LICENSE"] },
  libiconv: { license: "LGPL-2.1-or-later", files: ["COPYING.LIB"], only: true },
  libogg: { license: "BSD-3-Clause" },
  libopenmpt: { license: "BSD-3-Clause" },
  libpciaccess: { license: "MIT and similar (X11)" },
  libplacebo: {
    license: "LGPL-2.1-or-later",
    files: ["3rdparty/glad/LICENSE", "3rdparty/fast_float/LICENSE-MIT"],
  },
  libpng: { license: "libpng-2.0" },
  libtheora: { license: "BSD-3-Clause" },
  libudfread: { license: "LGPL-2.1-or-later" },
  libunibreak: { license: "Zlib" },
  libva: { license: "MIT" },
  libvorbis: { license: "BSD-3-Clause" },
  libvpl: { license: "MIT" },
  libvpx: {
    license: "BSD-3-Clause, with a patent licence",
    files: ["PATENTS", "third_party/x86inc/LICENSE", "third_party/libyuv/LICENSE"],
  },
  libwebp: { license: "BSD-3-Clause, with a patent licence", files: ["PATENTS"] },
  libx11: { ...x11, files: ["src/xlibi18n/lcUniConv/COPYRIGHT"] },
  libxau: x11,
  libxcb: x11,
  libxcursor: x11,
  libxext: x11,
  libxfixes: x11,
  libxi: x11,
  libxinerama: x11,
  libxml2: { license: "MIT" },
  libxrandr: x11,
  libxrender: x11,
  libxscrnsaver: x11,
  libxtrans: x11,
  libxv: x11,
  libxxf86vm: x11,
  macros: { ...x11, part: "build" },
  "nv-codec-headers": { license: "MIT", comment: "include/ffnvcodec/nvEncodeAPI.h", part: "headers" },
  openssl: { license: "Apache-2.0" },
  opus: { license: "BSD-3-Clause", files: ["LICENSE_PLEASE_READ.txt"] },
  shaderc: {
    license: "Apache-2.0, with glslang (BSD-3-Clause and others) and SPIRV-Tools (Apache-2.0)",
    files: ["third_party/glslang/LICENSE.txt", "third_party/spirv-tools/LICENSE", "third_party/spirv-headers/LICENSE"],
  },
  srt: { license: "MPL-2.0" },
  x264: { license: "GPL-2.0-or-later" },
  x265: {
    license: "GPL-2.0-or-later",
    files: ["source/dynamicHDR10/LICENSE.txt", "source/dynamicHDR10/json11/LICENSE.txt"],
  },
  xcbproto: { ...x11, part: "build" },
  // the W3C's test suite for libxml2's own tests; nothing of it is in the program, and its archive has no licence file
  xmlts: { license: "W3C test suite licence", only: true, part: "build" },
  xorgproto: {
    license: "MIT and similar (X11)",
    files: ["COPYING-x11proto", "COPYING-xextproto", "COPYING-inputproto", "COPYING-randrproto"],
    only: true,
    part: "headers",
  },
  xz: { license: "0BSD (liblzma)", files: ["COPYING", "COPYING.0BSD"], only: true },
  zimg: { license: "WTFPL" },
  zlib: { license: "Zlib" },
  zvbi: { license: "GPL-2.0-or-later" },
};

/** The same library under the names the recipes give it. */
const ALIAS: Record<string, string> = {
  fftw3: "fftw",
  gmplib: "gmp",
  ogg: "libogg",
  openmpt: "libopenmpt",
  theora: "libtheora",
  vorbis: "libvorbis",
  xmlts20130923: "xmlts",
};
function libraryOf(name: string): [string, Library] {
  // "libvpx-v1.16.0", "libunibreak-libunibreak_7_0", "zimg-release-3.0.6"
  const bare = LIBRARIES[name] ? name : name.replace(/-(v?\d.*|release-.*|libunibreak_.*)$/, "");
  const key = ALIAS[bare] ?? bare;
  const lib = LIBRARIES[key];
  if (!lib) throw new Error(`${name}: not in LIBRARIES; read its licence and add it`);
  return [key, lib];
}

/** Forges that serve a file by commit as it is; googlesource.com only does so in Base64, so its projects' own mirrors. */
const MIRROR: Record<string, string> = {
  "https://chromium.googlesource.com/webm/libvpx": "https://github.com/webmproject/libvpx",
  "https://chromium.googlesource.com/webm/libwebp": "https://github.com/webmproject/libwebp",
  "https://chromium.googlesource.com/external/fontconfig": "https://gitlab.freedesktop.org/fontconfig/fontconfig",
};
function rawUrl(s: Source, path: string): string | undefined {
  if ("svn" in s) return `${s.svn}/${path}?p=${s.rev}`;
  let repo: string;
  let ref: string;
  if ("git" in s) {
    repo = MIRROR[s.git] ?? s.git.replace(/\.git$/, "");
    ref = s.commit;
  } else {
    const gh =
      /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/(?:archive\/(?:refs\/tags\/)?|releases\/download\/)(v?[^/]+?)(?:\.tar\.gz|\/)/.exec(
        s.url,
      );
    if (!gh) return undefined;
    repo = gh[1] ?? "";
    ref = gh[2] ?? "";
  }
  if (repo.startsWith("https://github.com/"))
    return `${repo.replace("https://github.com/", "https://raw.githubusercontent.com/")}/${ref}/${path}`;
  if (/^https:\/\/(gitlab\.|code\.videolan\.org)/.test(repo)) return `${repo}/-/raw/${ref}/${path}`;
  return undefined;
}

/** Repositories inside another one (submodules, DEPS), at the commit or release whose text is the same (checked). */
const NESTED: Record<string, string> = {
  "third_party/glslang/":
    "https://raw.githubusercontent.com/KhronosGroup/glslang/5ed4003a18a10a9d1bd7e43aaf1664499abffa83/",
  "third_party/spirv-tools/":
    "https://raw.githubusercontent.com/KhronosGroup/SPIRV-Tools/c1cb30bb04e2bf911755a40df1242cc6e3d83e26/",
  "third_party/spirv-headers/":
    "https://raw.githubusercontent.com/KhronosGroup/SPIRV-Headers/ad9184e76a66b1001c29db9b0a3e87f646c64de0/",
  "3rdparty/glad/": "https://raw.githubusercontent.com/Dav1dde/glad/v2.0.8/",
  "3rdparty/fast_float/": "https://raw.githubusercontent.com/fastfloat/fast_float/v8.0.0/",
};

/** For a tarball of no forge whose text no other source has: the project's repository at the same release. */
const REPOSITORY: Record<string, string> = {
  bzip2: "https://gitlab.com/bzip2/bzip2/-/raw/bzip2-1.0.8",
  lame: "https://salsa.debian.org/multimedia-team/lame/-/raw/upstream/3.100",
  libopenmpt: "https://raw.githubusercontent.com/OpenMPT/openmpt/libopenmpt-0.8.7",
  libpng: "https://raw.githubusercontent.com/pnggroup/libpng/v1.6.58",
};

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const LICENCE = /^(licen[sc]e|copying|copyright)(\.\w+|-BSD2\.md)?$/i;

async function get(url: string): Promise<Buffer | undefined> {
  for (let i = 0; i < 2; i++)
    try {
      const r = await fetch(url, { headers: { "user-agent": "loge-notices" }, signal: AbortSignal.timeout(15_000) });
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      if (r.status < 500 && r.status !== 429) return undefined;
    } catch {
      // tried again
    }
  return undefined;
}

/** Every licence file of one source that LIBRARIES asks for. */
async function filesOf(s: Source, lib: Library): Promise<{ name: string; body: Buffer; comment?: true }[]> {
  if ("svn" in s) {
    const names = ["COPYING", "LICENSE"];
    const got = await Promise.all(names.map((n) => get(rawUrl(s, n) ?? "")));
    return names.map((name, i) => {
      const body = got[i];
      if (!body) throw new Error(`${s.name}: ${name} cannot be fetched`);
      return { name, body };
    });
  }
  const mark = join(cache, `${sourceKey(s).replaceAll("/", "_")}.name`);
  if (!existsSync(mark)) {
    console.error(`  ${s.name}`);
    writeFileSync(mark, await fetchSource(s, cache, join(cache, ".work")));
    rmSync(join(cache, ".work"), { recursive: true, force: true });
  }
  const archive = join(cache, readFileSync(mark, "utf8"));
  const tar = (...args: string[]) => execFileSync("tar", args, { maxBuffer: 1 << 28 });
  const all = tar("-tf", archive).toString().split("\n");
  const top = all[0]?.split("/")[0] ?? "";
  const wanted = lib.only
    ? []
    : all.map((f) => f.slice(top.length + 1)).filter((f) => f && !f.includes("/") && LICENCE.test(f));
  const names = [...new Set([...wanted, ...(lib.files ?? [])])];
  // a release tarball may lack what the repository has at the side (a patent text); at least one must be there
  const present = [...names, ...(lib.comment ? [lib.comment] : [])].filter((n) => all.includes(`${top}/${n}`));
  if (!present.length) return [];
  // all in one pass: unpacking openssl or harfbuzz once per file would take minutes
  const to = mkdtempSync(join(tmpdir(), "loge-notices-"));
  try {
    tar("-xf", archive, "-C", to, ...present.map((n) => `${top}/${n}`));
    return present.map((name) => ({
      name,
      body: readFileSync(join(to, top, name)),
      ...(name === lib.comment ? { comment: true as const } : {}),
    }));
  } finally {
    rmSync(to, { recursive: true, force: true });
  }
}

async function main() {
  const all = JSON.parse(readFileSync(join(root, "scripts/desktop/components.json"), "utf8")) as Components;
  const version = Object.values(all)[0]?.ffmpeg?.version ?? "";
  mkdirSync(cache, { recursive: true });
  const notice: LibraryNotices = {
    of: `jellyfin-ffmpeg ${version}`,
    generated: new Date().toISOString().slice(0, 10),
    targets: {},
    libraries: {},
    texts: {},
  };
  const urls = new Map<string, Set<string>>();
  for (const [target, comps] of Object.entries(all)) {
    const sources = comps.ffmpeg?.sources ?? [];
    notice.targets[target] = sources.map(sourceKey).sort();
    for (const s of sources) {
      const key = sourceKey(s);
      if (notice.libraries[key]) continue;
      const [name, lib] = libraryOf(s.name);
      const files = await filesOf(s, lib);
      if (!files.length && lib.part !== "build") throw new Error(`${s.name}: no licence file found`);
      notice.libraries[key] = {
        name,
        license: lib.license,
        project: "git" in s ? s.git.replace(/\.git$/, "") : "svn" in s ? s.svn : s.url,
        ...(lib.part ? { part: lib.part } : {}),
        files: files.map((f) => ({ name: f.name, sha256: sha256(f.body), ...(f.comment ? { comment: true } : {}) })),
      };
      for (const f of files) {
        if (f.comment) leadingComment(f.body.toString("utf8"));
        const h = sha256(f.body);
        const from = urls.get(h) ?? new Set<string>();
        const own = rawUrl(s, f.name);
        if (own) from.add(own);
        for (const [at, url] of Object.entries(NESTED))
          if (f.name.startsWith(at)) from.add(url + f.name.slice(at.length));
        if (REPOSITORY[name]) from.add(`${REPOSITORY[name]}/${f.name}`);
        urls.set(h, from);
      }
    }
  }
  const lost: string[] = [];
  // GitHub first: the build fetches these too, and has the other forges only for what GitHub has not
  const order = (u: string) => (u.startsWith("https://raw.githubusercontent.com/") ? 0 : 1);
  const find = async ([h, from]: [string, Set<string>]) => {
    for (const u of [...from].sort((a, b) => order(a) - order(b))) {
      const body = await get(u);
      if (body && sha256(body) === h) return [h, u] as const;
    }
    const who = Object.values(notice.libraries).filter((l) => l.files.some((f) => f.sha256 === h));
    lost.push(
      `${who.map((l) => `${l.name} ${l.files.find((f) => f.sha256 === h)?.name}`).join(", ")} (tried ${[...from].join(", ") || "none"})`,
    );
    return [h, ""] as const;
  };
  const todo = [...urls].sort(([a], [b]) => (a < b ? -1 : 1));
  for (let i = 0; i < todo.length; i += 12)
    Object.assign(notice.texts, Object.fromEntries(await Promise.all(todo.slice(i, i + 12).map(find))));
  if (lost.length) throw new Error(`no address gives these texts:\n  ${lost.join("\n  ")}`);
  const file = join(root, "scripts/desktop/notices", `ffmpeg-${version}.json`);
  writeFileSync(file, `${JSON.stringify(notice, null, 2)}\n`);
  console.log(`${basename(file)}: ${Object.keys(notice.libraries).length} libraries, ${urls.size} texts`);
}

await main();
