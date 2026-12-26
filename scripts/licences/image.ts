// The licences of the server image: /app/licenses, written while the image is built (Dockerfile) from what is really in
// it, so a new Debian package or npm package appears by itself.
//
//   node scripts/licences/image.ts write     in the image's last build step; ends with the check
//   node scripts/licences/image.ts check     in a finished image (scripts/smoke.sh): fails when something is missing
//
// Loge passes on this image, so also what Debian and Node put into it. The services Loge starts (Jellyfin and others) are
// images of their makers: Docker on the user's computer pulls them from there.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NpmSources } from "../release/sources.ts";
import { copyleftOf, installedIn, type Notice, namesIn, noticeProblems, noticeText } from "./notices.ts";

export interface DebianPackage {
  name: string;
  version: string;
  source: string;
  sourceVersion: string;
}

const FORMAT = ["Package", "Version", "source:Package", "source:Version"]
  .map((f) => `\${${f}}`)
  .join("\\t")
  .concat("\\n");

/** The output of dpkg-query in FORMAT. */
export const parseDpkg = (out: string): DebianPackage[] =>
  out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [name = "", version = "", source = "", sourceVersion = ""] = l.split("\t");
      return { name, version, source, sourceVersion };
    });

/** Debian keeps every source package it ever published there, by name and version. */
export const debianSource = (p: DebianPackage) =>
  `https://snapshot.debian.org/package/${encodeURIComponent(p.source)}/${encodeURIComponent(p.sourceVersion)}/`;

export const debianMarkdown = (packages: DebianPackage[]) => `# The Debian packages in this image

The image is built on Debian (through the official Node image) and adds \`smbclient\` from Samba with what it needs. The
packages are Debian's own, unmodified. Many are under the GPL or LGPL, Samba under the GPL-3.0-or-later.

- The licence and copyright of each package: \`/usr/share/doc/<package>/copyright\` in this image. The texts of the common
  licences: \`/usr/share/common-licenses/\`.
- The complete source of each package, with Debian's changes and build recipe: the address in the table, exactly the
  version in this image. Or in a Debian of the same release with \`deb-src\` in its sources: \`apt-get source <source>=<version>\`.

| Package | Version | Source package | Source |
|---|---|---|---|
${packages.map((p) => `| ${p.name} | ${p.version} | ${p.source} ${p.sourceVersion} | ${debianSource(p)} |`).join("\n")}
`;

/** Where the source of each npm package under a copyleft licence is; the pins are those of the desktop packages. */
export function npmSourceRows(copyleft: Notice[], pins: NpmSources): { rows: string[]; missing: string[] } {
  const rows: string[] = [];
  const missing: string[] = [];
  for (const n of copyleft) {
    const pin = Object.entries(pins).find(([id, p]) => id.endsWith(`@${n.version}`) && p.packages.includes(n.name));
    const source = pin?.[1].sources.find((s) => "url" in s);
    if (source && "url" in source) rows.push(`| ${n.name} ${n.version} | ${n.license} | ${source.url} |`);
    else
      missing.push(`${n.name}@${n.version}: ${n.license}, but scripts/desktop/npm-sources.json has no source for it`);
  }
  return { rows, missing };
}

export const readme = (node: string, rows: string[]) => `# What is in the Loge server image, and under which licence

Loge is under the AGPL-3.0-only: \`/app/LICENSE\`. Its source: https://github.com/loge-media/loge

| Part | Licences and notices |
|---|---|
| Loge's panel in the browser: libraries, fonts | \`/app/web/dist/licenses.txt\`, also at \`/licenses.txt\` of the panel |
| Loge's player in the browser: libraries, fonts | \`/app/player/dist/licenses.txt\`, also at \`/licenses.txt\` of the player |
| npm packages of the server (\`/app/node_modules\`) | \`npm-packages.txt\` next to this file |
| Debian packages, with where their source is | \`debian-packages.md\` next to this file |
| Node ${node} | \`/usr/local/LICENSE\`; npm and Corepack below \`/usr/local/lib/node_modules\`, Yarn in \`/opt\` |

npm packages whose licence asks for the source:

| Package | Licence | Source |
|---|---|---|
${rows.join("\n")}

The services Loge sets up (Jellyfin, for example) are not in this image. Docker pulls their makers' own images.
`;

export interface Where {
  app: string;
  /** the image's root folder; another one in the tests */
  root: string;
  debian: DebianPackage[];
}

/** What is missing in the image; empty when all of it is there. */
export function imageProblems({ app, root, debian }: Where): string[] {
  const out: string[] = [];
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  const need = (path: string, what: RegExp) => {
    if (!what.test(read(path))) out.push(`${path} is missing or not what it should be`);
  };
  need(join(app, "LICENSE"), /GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3/);
  need(join(root, "usr/local/LICENSE"), /Node\.js/);
  need(join(root, "usr/share/common-licenses/GPL-3"), /GNU GENERAL PUBLIC LICENSE\s+Version 3/);
  for (const ui of ["web", "player"]) {
    const at = join(app, ui, "dist", "licenses.txt");
    need(at, /SIL OPEN FONT LICENSE/);
    const names = namesIn(read(at));
    for (const p of ["react", "tailwindcss", "@fontsource-variable/geist"])
      if (![...names].some((n) => n.startsWith(`${p} `))) out.push(`${at} does not name ${p}`);
  }
  const packages = installedIn(app);
  if (!packages.length) out.push(`${app}/node_modules is empty`);
  out.push(...noticeProblems(packages));
  const listed = namesIn(read(join(app, "licenses/npm-packages.txt")));
  const summary = read(join(app, "licenses/README.md"));
  for (const n of packages)
    if (!listed.has(`${n.name} ${n.version}`)) out.push(`npm-packages.txt does not name ${n.name} ${n.version}`);
  for (const n of copyleftOf(packages))
    if (!summary.includes(`| ${n.name} ${n.version} |`)) out.push(`README.md does not say where ${n.name}'s source is`);
  const table = read(join(app, "licenses/debian-packages.md"));
  if (!debian.length) out.push("no Debian packages found");
  for (const p of debian) {
    if (!table.includes(`| ${p.name} | ${p.version} |`)) out.push(`debian-packages.md does not name ${p.name}`);
    if (!existsSync(join(root, "usr/share/doc", p.name, "copyright"))) out.push(`${p.name} has no copyright file`);
  }
  return out;
}

function main(cmd = "") {
  const app = "/app";
  const debian = parseDpkg(execFileSync("dpkg-query", ["-W", "-f", FORMAT], { encoding: "utf8" }));
  if (cmd === "write") {
    const to = join(app, "licenses");
    const packages = installedIn(app);
    const pins = JSON.parse(
      readFileSync(fileURLToPath(new URL("../desktop/npm-sources.json", import.meta.url)), "utf8"),
    ) as NpmSources;
    const { rows, missing } = npmSourceRows(copyleftOf(packages), pins);
    if (missing.length) throw new Error(missing.join("\n"));
    mkdirSync(to, { recursive: true });
    writeFileSync(join(to, "README.md"), readme(process.version, rows));
    writeFileSync(join(to, "debian-packages.md"), debianMarkdown(debian));
    writeFileSync(
      join(to, "npm-packages.txt"),
      noticeText(
        "Loge server: the npm packages in /app/node_modules",
        "Each under its own licence. Written while the image was built, from what is installed in it.",
        packages,
      ),
    );
  } else if (cmd !== "check") throw new Error("image.ts write|check");
  const bad = imageProblems({ app, root: "/", debian });
  if (bad.length) throw new Error(`licences of the image:\n  ${bad.join("\n  ")}`);
  console.log(`licences: ${debian.length} Debian packages, ${installedIn(app).length} npm packages, both web apps`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  try {
    main(process.argv[2]);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
