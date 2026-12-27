// A browser as old as the build allows: a page without everything that one of the build's target browsers does not have,
// by MDN's list. What Loge or a library uses without asking for it first then fails here, and not only at somebody's
// home. JavaScript only: CSS a browser does not know is skipped, and shows as a difference in looks at most.

import bcd from "@mdn/browser-compat-data" with { type: "json" };
import type { CompatStatement, Identifier, SimpleSupportStatement } from "@mdn/browser-compat-data";
import { resolveConfig } from "vite";

const NAMES = { chrome: "chrome", edge: "edge", firefox: "firefox", safari: "safari", ios: "safari_ios" } as const;
type Target = [browser: (typeof NAMES)[keyof typeof NAMES], version: number];

/** What the build is made for, as Vite resolves it: `chrome111` becomes `["chrome", 111]`. */
async function targets(configFile: string): Promise<Target[]> {
  const { build } = await resolveConfig({ configFile, logLevel: "silent" }, "build");
  return [build.target || []].flat().flatMap((t): Target[] => {
    const [, name = "", version] = /^([a-z]+)([\d.]+)$/.exec(t) ?? [];
    return name in NAMES ? [[NAMES[name as keyof typeof NAMES], Number(version)]] : [];
  });
}

const upTo = (added: string | false | null | undefined, version: number) =>
  typeof added === "string" && Number.parseFloat(added.replace("≤", "")) <= version;
/** In part counts, too: what is left out there is written down in words only. */
const has = (s: SimpleSupportStatement, version: number) =>
  !s.flags && !s.prefix && !s.alternative_name && upTo(s.version_added, version) && !upTo(s.version_removed, version);

const missing = (c: CompatStatement | undefined, all: Target[]) =>
  !!c &&
  all.some(([browser, version]) => {
    const s = c.support[browser];
    return !!s && ![s].flat().some((x) => has(x, version));
  });

/** For `addInitScript`. `configFile`: the build's Vite configuration. */
export async function olderBrowser(configFile: string): Promise<string> {
  const all = await targets(configFile);
  if (all.length < 3) throw new Error(`the build names no browsers it is made for: ${JSON.stringify(all)}`);
  /** `["AbortSignal", "any"]`, `["Element", "prototype", "checkVisibility"]`, `["Iterator"]` (the whole of it) */
  const gone: string[][] = [];
  const gather = (x: Identifier, top: boolean, paths: (name: string, isStatic: boolean) => string[][]) => {
    for (const [key, y] of Object.entries(x) as [string, Identifier][]) {
      if (key === "__compat" || key.endsWith("_event")) continue;
      const name = key.replace(/_static$/, "");
      if (missing(y.__compat, all)) gone.push(...paths(name, name !== key));
      else if (top) {
        gather(y, false, (member, isStatic) => {
          // the list of the language itself does not say which are static
          const own = [name, member];
          const inherited = name === "Window" ? [member] : [name, "prototype", member];
          return x === bcd.api ? [isStatic ? own : inherited] : [own, inherited];
        });
      }
    }
  };
  gather(bcd.api as Identifier, true, (name) => [[name]]);
  gather(bcd.javascript.builtins as Identifier, true, (name) => [[name]]);
  return `for (const path of ${JSON.stringify(gone)}) {
    const name = path.pop();
    const of = path.reduce((x, key) => x?.[key], globalThis);
    if (of) delete of[name];
  }`;
}
