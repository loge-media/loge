// A Vite plugin for the two web apps (web/, player/): writes licenses.txt next to index.html, with every package whose
// code, style sheet or font is in the bundle and its licence. Vite's own build.license reads the code only, so the fonts
// and Tailwind's style sheet would be missing. A package without a text, or under a licence nobody read, fails the build.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { Plugin } from "vite";
import { copyleftOf, type Notice, noticeProblems, noticeText, packageDir, readPackage, sorted } from "./notices.ts";

export const FILE = "licenses.txt";

/** Vite is Loge's own dependency, Rolldown is Vite's. */
const bundlerDir = (name: string) => {
  const vite = dirname(createRequire(import.meta.url).resolve("vite/package.json"));
  return name === "vite" ? vite : dirname(createRequire(join(vite, "package.json")).resolve("rolldown/package.json"));
};

/** `@import "name…"` in Loge's own style sheets: the plugins resolve these before the bundler sees them. */
export const importedPackages = (css: string) =>
  [...css.matchAll(/@import\s+(?:url\()?["']((?:@[^/"']+\/)?[^./"'][^/"']*)/g)]
    .map((m) => m[1] ?? "")
    .filter((name) => !/^https?:/.test(name));

/** Code the bundler adds itself: `\0vite/preload-helper.js`, `\0rolldown/runtime.js`. */
export const bundlerOf = (id: string) => /^\0(vite|rolldown)\//.exec(id)?.[1];

export function licences(app: string): Plugin {
  const styles = new Set<string>();
  let root = "";
  return {
    name: "loge-licences",
    apply: "build",
    enforce: "pre",
    configResolved(config) {
      root = config.root;
    },
    buildStart() {
      styles.clear();
    },
    transform(_code, id) {
      const file = id.replace(/\?.*$/, "");
      if (!/\.(css|pcss)$/.test(file) || packageDir(file)) return;
      // from the file: Tailwind's plugin has already put the imported style sheets in their place
      for (const name of importedPackages(readFileSync(file, "utf8"))) {
        const dir = createRequire(file)
          .resolve.paths(name)
          ?.map((d) => join(d, name))
          .find((d) => {
            try {
              return readPackage(d).length > 0;
            } catch {
              return false;
            }
          });
        if (!dir) this.error(`${file}: @import "${name}": no such package`);
        styles.add(dir);
      }
    },
    generateBundle(_options, bundle) {
      const dirs = new Set(styles);
      for (const out of Object.values(bundle)) {
        const from =
          out.type === "asset"
            ? out.originalFileNames.map((f) => resolve(root, f))
            : Object.entries(out.modules).flatMap(([id, m]) => (m.renderedLength ? [id] : []));
        for (const id of from) {
          const bundler = bundlerOf(id);
          const dir = bundler ? bundlerDir(bundler) : packageDir(id);
          if (dir) dirs.add(dir);
        }
      }
      const notices: Notice[] = sorted([...dirs].flatMap(readPackage));
      const bad = [
        ...noticeProblems(notices),
        ...copyleftOf(notices).map((n) => `${n.name}@${n.version}: ${n.license} needs its source with the bundle`),
      ];
      if (bad.length) this.error(`licences of ${app}:\n  ${bad.join("\n  ")}`);
      this.emitFile({
        type: "asset",
        fileName: FILE,
        source: noticeText(
          `${app}: the libraries and fonts in this web app`,
          `Loge itself is under the AGPL-3.0-only. Its web app is built from the packages below, each under its own licence.
Written by the build from what is really in the bundle.`,
          notices,
        ),
      });
    },
  };
}
