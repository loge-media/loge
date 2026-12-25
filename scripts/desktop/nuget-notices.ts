// The notices of the NuGet packages inside the pinned Jellyfin (its jellyfin.deps.json), per target, checked in as
// scripts/desktop/notices/jellyfin-<version>.json. For a new Jellyfin version, after components.json:
//
//   node scripts/desktop/nuget-notices.ts
//
// For each package: its nuspec on nuget.org (licence expression, licence file or licence URL, copyright, project) and
// the licence and notice files inside the package, kept by where they are and their SHA-256 (the texts name third
// parties; the build fetches them and checks the hash). A licence this script cannot name makes it fail: add
// the package to LICENSE_BY_HAND below after reading its licence, with where it says so. test/desktop-sources.test.ts
// checks the result offline, and scripts/desktop/build.ts compares it with the deps.json of what it unpacks.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ATTRIBUTION, type NoticeFile, nugetOf, PERMISSIVE } from "../release/sources.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cache = join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? tmpdir(), ".cache"), "loge-sources");
const FLAT = "https://api.nuget.org/v3-flatcontainer";

// Licence URLs of older nuspecs, as their pages name them (read 2026-12-25)
const LICENSE_URL: Record<string, string> = {
  "https://github.com/dotnet/corefx/blob/master/LICENSE.TXT": "MIT",
  "https://github.com/dotnet/runtime/blob/main/LICENSE.TXT": "MIT",
  "https://github.com/dotnet/aspnetcore/blob/main/LICENSE.txt": "MIT",
  "https://raw.githubusercontent.com/dotnet/aspnetcore/2.0.0/LICENSE.txt": "Apache-2.0",
};

// Packages whose nuspec names no licence this script reads, with the licence their package or project states
// (read 2026-12-25), and the text when the package has none
const gh = (repo: string, commit: string, path: string) =>
  `https://raw.githubusercontent.com/${repo}/${commit}/${path}`;
const LICENSE_BY_HAND: Record<string, { license: string; where: string; text?: string }> = {
  "DotNet.Glob/3.1.3": {
    license: "MIT",
    where: "LICENSE of the nuspec's repository commit",
    text: gh("dazinator/DotNet.Glob", "6f8a320a9cc6069e80f36bb24f777a21d1c48064", "LICENSE"),
  },
  "Ignore/0.2.1": {
    license: "MIT",
    where: "LICENSE of the nuspec's repository commit",
    text: gh("goelhardik/ignore", "f7c6f07d66d0e1043d901a2ab2f58daca1862066", "LICENSE"),
  },
  "LrcParser/2025.623.0": {
    license: "MIT",
    where: "LICENSE of the nuspec's repository commit",
    text: gh("karaoke-dev/LrcParser", "ae8e5a182e7841a8150e852bb8cd6a9e01be3548", "LICENSE"),
  },
  "Morestachio/5.0.1.670": {
    license: "CC-BY-SA-4.0",
    where: "LICENSE of the nuspec's repository commit",
    text: gh("JPVenson/morestachio", "e18f9ef71583a4967f29874497dc8b6d92d1e0e3", "LICENSE"),
  },
  "prometheus-net.DotNetRuntime/4.4.1": {
    license: "MIT",
    where: "LICENSE.txt of the project (the nuspec names no commit; tag 4.4.1)",
    text: gh("djluck/prometheus-net.DotNetRuntime", "4.4.1", "LICENSE.txt"),
  },
  "libse/4.0.12": {
    license: "LGPL-3.0-only",
    where: "LICENSE.txt in the package, and src/libse/LICENSE.txt of the nuspec's repository commit",
  },
  "Ude.NetStandard/1.2.0": {
    license: "MPL-1.1 OR GPL-2.0-or-later OR LGPL-2.1-or-later",
    where: "COPYING in the package points to license/; README.md of the repository, tag 1.2",
    text: gh("yinyue200/ude", "11a9ba81e2562e22129285b0c4a281b6f9f3e71f", "license/MPL-1.1.txt"),
  },
};
// the standard texts, for a package that names its licence but carries no text
const SPDX = (id: string) => `https://raw.githubusercontent.com/spdx/license-list-data/v3.27.0/text/${id}.txt`;

export interface Pkg {
  id: string;
  version: string;
  license: string;
  /** where the licence was read: expression, file in the package, licence URL, or by hand */
  from: string;
  copyright?: string;
  project?: string;
  files: { name: string; text: string; url: string; archive?: string }[];
}

function sh(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
}

async function get(url: string): Promise<string> {
  mkdirSync(cache, { recursive: true });
  const to = join(cache, createHash("sha256").update(url).digest("hex").slice(0, 16));
  if (existsSync(to)) return to;
  for (let i = 0; ; i++) {
    const r = await fetch(url, { redirect: "follow" });
    if (r.ok) {
      writeFileSync(to, Buffer.from(await r.arrayBuffer()));
      return to;
    }
    if (i === 2) throw new Error(`${url}: HTTP ${r.status}`);
    await new Promise((ok) => setTimeout(ok, 2000 * (i + 1)));
  }
}

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const tag = (xml: string, name: string) =>
  new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml)?.[1]?.trim().replace(/&amp;/g, "&");

async function depsJson(target: string, url: string, sum: string): Promise<string> {
  const archive = await get(url);
  const got = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (got !== sum) throw new Error(`${target}: ${url} has SHA-256 ${got}, components.json says ${sum}`);
  if (url.endsWith(".zip")) return sh("unzip", ["-p", archive, "*jellyfin.deps.json"]);
  const list = sh("tar", ["-tf", archive]).split("\n");
  const entry = list.find((l) => l.endsWith("/jellyfin.deps.json") || l === "jellyfin.deps.json");
  if (!entry) throw new Error(`${target}: no jellyfin.deps.json in ${url}`);
  return sh("tar", ["-xOf", archive, entry]);
}

const unnamed: string[] = [];

async function describe(id: string, version: string): Promise<Pkg> {
  const lid = id.toLowerCase();
  const lv = version.toLowerCase();
  const nuspec = readFileSync(await get(`${FLAT}/${lid}/${lv}/${lid}.nuspec`), "utf8");
  const nupkg = await get(`${FLAT}/${lid}/${lv}/${lid}.${lv}.nupkg`);
  const entries = sh("unzip", ["-Z1", nupkg]).split("\n").filter(Boolean);
  // the licence and notice texts at the package's top (Apache-2.0 asks to pass NOTICE on)
  const nupkgUrl = `${FLAT}/${lid}/${lv}/${lid}.${lv}.nupkg`;
  const archive = sha256(readFileSync(nupkg));
  const inside = (name: string) => ({ name, text: sh("unzip", ["-p", nupkg, name]), url: nupkgUrl, archive });
  const files: Pkg["files"] = entries
    .filter((e) => /^(license|licence|notice|third-party-notices|thirdpartynotices|copying)[^/]*$/i.test(e))
    .map(inside);
  const lic = /<license\s+type="(expression|file)"[^>]*>([^<]+)<\/license>/.exec(nuspec);
  const licenseUrl = tag(nuspec, "licenseUrl");
  let license: string | undefined;
  let from: string;
  if (lic?.[1] === "expression") {
    license = lic[2]?.trim();
    from = "nuspec licence expression";
  } else if (lic?.[1] === "file") {
    const name = lic[2]?.trim() ?? "";
    const text = entries.includes(name) ? sh("unzip", ["-p", nupkg, name]) : "";
    if (text && !files.some((f) => f.name === name)) files.push(inside(name));
    license = classify(text);
    from = `licence file ${name} in the package`;
  } else {
    license = (licenseUrl && LICENSE_URL[licenseUrl]) ?? /licenses\.nuget\.org\/(.+)$/.exec(licenseUrl ?? "")?.[1];
    from = `licence URL ${licenseUrl}`;
  }
  const byHand = LICENSE_BY_HAND[`${id}/${version}`];
  if (byHand && (!license || lic?.[1] === "file")) {
    license = byHand.license;
    from = `by hand: ${byHand.where}`;
    if (byHand.text)
      files.push({ name: byHand.text, text: readFileSync(await get(byHand.text), "utf8"), url: byHand.text });
  }
  // a licence by name only: its standard text (the copyright line is the nuspec's)
  if (license && !files.length)
    for (const one of license.split(/\s+(?:OR|AND|WITH)\s+/).map((x) => x.replace(/[()]/g, "")))
      files.push({ name: SPDX(one), text: readFileSync(await get(SPDX(one)), "utf8"), url: SPDX(one) });
  if (!license) unnamed.push(`${id}/${version} (${from})`);
  return {
    id,
    version,
    license: license ?? "",
    from,
    copyright: tag(nuspec, "copyright"),
    project: tag(nuspec, "projectUrl") ?? /<repository[^>]*url="([^"]+)"/.exec(nuspec)?.[1],
    files,
  };
}

/** Only the texts that say what they are without doubt; anything else goes by hand. */
function classify(text: string): string | undefined {
  const t = text.replace(/\s+/g, " ");
  if (/Permission is hereby granted, free of charge, to any person obtaining a copy/.test(t)) return "MIT";
  if (/Apache License,? Version 2\.0/.test(t) && /TERMS AND CONDITIONS/.test(t)) return "Apache-2.0";
  return undefined;
}

async function main() {
  const all = JSON.parse(readFileSync(join(root, "scripts/desktop/components.json"), "utf8")) as Record<
    string,
    Record<string, { version: string; url: string; sha256: string }>
  >;
  const versions = new Set(Object.values(all).map((t) => t.jellyfin?.version));
  if (versions.size !== 1) throw new Error(`Jellyfin has several versions: ${[...versions].join(", ")}`);
  const [version = ""] = versions;
  const targets: Record<string, string[]> = {};
  const pkgs = new Map<string, Pkg>();
  for (const [target, comps] of Object.entries(all)) {
    const j = comps.jellyfin;
    if (!j) continue;
    const list = nugetOf(await depsJson(target, j.url, j.sha256));
    targets[target] = list;
    for (const key of list) {
      const [id = "", version = ""] = key.split("/");
      if (!pkgs.has(key)) pkgs.set(key, await describe(id, version));
    }
  }
  if (unnamed.length) throw new Error(`no licence this script can name, see LICENSE_BY_HAND:\n${unnamed.join("\n")}`);
  const packages: NoticeFile["packages"] = {};
  for (const [key, p] of [...pkgs].sort(([a], [b]) => a.localeCompare(b))) {
    const files = p.files.map((f) => ({
      name: f.name,
      sha256: sha256(f.text),
      url: f.url,
      ...(f.archive ? { archive: { sha256: f.archive } } : {}),
    }));
    packages[key] = {
      license: p.license,
      from: p.from,
      ...(p.copyright ? { copyright: p.copyright } : {}),
      ...(p.project ? { project: p.project } : {}),
      files,
    };
  }
  const notice: NoticeFile = {
    jellyfin: version,
    generated: new Date().toISOString().slice(0, 10),
    targets,
    packages,
  };
  const dir = join(root, "scripts/desktop/notices");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `jellyfin-${version}.json`), `${JSON.stringify(notice, null, 2)}\n`);
  const odd = Object.entries(packages).filter(([, p]) => !PERMISSIVE.has(p.license) && !ATTRIBUTION.has(p.license));
  console.log(
    `${pkgs.size} packages${odd.length ? `; not on the permissive list: ${odd.map(([k, p]) => `${k} (${p.license})`).join(", ")}` : ""}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
