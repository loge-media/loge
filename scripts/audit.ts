// CI: known vulnerabilities in the packages Loge ships, that is, what the server runs and what is built into the
// panel's and the player's pages. `pnpm audit --prod` does not answer that: the pages' packages are devDependencies
// (Vite bundles them), and vitest and Vite count as production through an optional peer of better-auth.
//
// Fails for "moderate" and above when there is a fixed version. Everything else, and a registry that does not answer, is
// a warning. An advisory that does not concern Loge: its GHSA id in `auditConfig.ignoreGhsas` of pnpm-workspace.yaml.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** devDependencies that only build, check or test. One that is not listed here counts as shipped. */
const TOOLS = new Set([
  "@biomejs/biome",
  "@tailwindcss/vite",
  "@tanstack/router-plugin",
  "@vitejs/plugin-react",
  "playwright",
  "tailwindcss",
  "typescript",
  "vite",
  "vitest",
]);
const isTool = (name: string) => TOOLS.has(name) || name.startsWith("@types/");

/** pnpm lists at most this many paths to a package; the ones it left out may be shipped */
const PATHS_MAX = 100;

export interface Advisory {
  module_name: string;
  severity: string;
  title: string;
  url: string;
  patched_versions?: string;
  findings: { version: string; paths: string[] }[];
}

/** Versions of the package that Loge ships: reached from one of its dependencies without passing through a tool. */
export function shipped(a: Advisory): string[] {
  return a.findings
    .filter(
      (f) =>
        f.paths.length >= PATHS_MAX ||
        // ".>better-auth>vitest>vite"; the first part is the project
        f.paths.some((p) => !p.split(">").slice(1).some(isTool)),
    )
    .map((f) => f.version);
}

export function judge(advisories: Advisory[]): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const a of advisories) {
    const versions = shipped(a);
    if (!versions.length) continue;
    const line = `${a.module_name} ${versions.join(", ")} (${a.severity}): ${a.title}. ${
      a.patched_versions ? `Fixed in ${a.patched_versions}` : "No fixed version yet"
    }. ${a.url}`;
    const fails = a.patched_versions && !["info", "low"].includes(a.severity);
    (fails ? errors : warnings).push(line);
  }
  return { errors, warnings };
}

/** The report of `pnpm audit --json`; null when what it printed is not one (it could not ask the registry). */
export function parse(stdout: string): Advisory[] | null {
  try {
    const advisories = (JSON.parse(stdout) as { advisories?: Record<string, Advisory> }).advisories;
    return advisories && typeof advisories === "object" ? Object.values(advisories) : null;
  } catch {
    return null;
  }
}

function main(): number {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  let said = "";
  for (let i = 0; i < 3; i++) {
    const r = spawnSync("pnpm", ["audit", "--json", "--fetch-retries=1", "--fetch-timeout=20000"], {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    // pnpm ends with 1 for a finding and for an error alike: only the report tells
    const advisories = parse(r.stdout ?? "");
    if (advisories) {
      const { errors, warnings } = judge(advisories);
      for (const w of warnings) console.log(`::warning::${w}`);
      for (const e of errors) console.log(`::error::${e}`);
      const { dependencies } = JSON.parse(readFileSync(`${cwd}package.json`, "utf8")) as { dependencies: object };
      if (!errors.length)
        console.log(
          `no known vulnerability to fix (${Object.keys(dependencies).length} runtime packages and what the pages bundle)`,
        );
      return errors.length ? 1 : 0;
    }
    said = (r.error?.message ?? `${r.stderr}${r.stdout}`).trim().split("\n")[0] ?? "";
  }
  console.log(`::warning::the packages were not checked, the registry did not answer: ${said}`);
  return 0;
}

if (import.meta.main) process.exit(main());
