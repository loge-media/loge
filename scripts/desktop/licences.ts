// What a built Loge Desktop must carry about licences: checked by the build on every platform and again by the smoke
// test on the installed package. A new component without a text goes red here and in test/licences.test.ts.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { copyleftOf, installedIn, namesIn } from "../licences/notices.ts";
import type { NpmSources } from "../release/sources.ts";

const GPL2 = /GNU GENERAL PUBLIC LICENSE\s+Version 2/;
const GPL3 = /GNU GENERAL PUBLIC LICENSE\s+Version 3/;
const AGPL3 = /GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3/;

/** Where a package has the licence of each component of components.json, and words only that text has. */
export const TEXT_OF: Record<string, [string, RegExp]> = {
  node: ["licenses/node.txt", /Node\.js is licensed/],
  jellyfin: ["licenses/jellyfin.txt", GPL2],
  ffmpeg: ["licenses/ffmpeg.txt", GPL3],
  icu: ["licenses/icu.txt", /UNICODE, INC\. LICENSE AGREEMENT|COPYRIGHT AND PERMISSION NOTICE/],
  gelato: ["licenses/gelato.txt", GPL3],
  aiostreams: ["runtime/aiostreams/LICENSE", AGPL3],
  "better-sqlite3": ["licenses/better-sqlite3.txt", /Permission is hereby granted/],
  webview2: ["licenses/webview2/LICENSE.txt", /Microsoft/],
};

/** What is missing in a package's folder (with licenses/, app/ and runtime/); empty when all of it is there. */
export function licenceProblems(folder: string, components: string[], pins: NpmSources): string[] {
  const out: string[] = [];
  const read = (path: string) => (existsSync(join(folder, path)) ? readFileSync(join(folder, path), "utf8") : "");
  const need = (path: string, what: RegExp) => {
    if (!what.test(read(path))) out.push(`${path} is missing or not what it should be`);
  };
  need("licenses/loge.txt", AGPL3);
  const summary = read("licenses/README.md");
  for (const c of components) {
    const text = TEXT_OF[c];
    if (text) need(...text);
    else out.push(`${c}: nobody said where its licence is (scripts/desktop/licences.ts, TEXT_OF)`);
    if (!summary.includes(`\n| ${c} | `)) out.push(`licenses/README.md does not name ${c}`);
  }
  need("licenses/jellyfin-nuget.md", /^# The NuGet packages inside Jellyfin /);
  need("licenses/ffmpeg-libraries.md", /^\| x264 \| /m);
  for (const web of ["licenses/web-panel.txt", "licenses/web-player.txt"]) need(web, /SIL OPEN FONT LICENSE/);
  const packages = installedIn(join(folder, "app"));
  const listed = namesIn(read("licenses/npm-packages.txt"));
  if (!packages.length) out.push("app/node_modules is empty");
  for (const n of packages)
    if (!listed.has(`${n.name} ${n.version}`)) out.push(`licenses/npm-packages.txt does not name ${n.name}`);
  for (const n of copyleftOf(packages)) {
    const id = Object.entries(pins).find(([k, p]) => k.endsWith(`@${n.version}`) && p.packages.includes(n.name))?.[0];
    if (!id || !summary.includes(`| ${id} `)) out.push(`licenses/README.md does not say where ${n.name}'s source is`);
  }
  return out;
}
