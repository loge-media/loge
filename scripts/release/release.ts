// The release's command line, for .github/workflows/release.yml and for a dry run on this computer (docs/release.md).
//
//   node scripts/release/release.ts version [--ref REF] [--event NAME] [--platforms LIST]
//       Loge's version for a tag or branch, whether it publishes (a pushed tag only), the desktop targets to build;
//       with $GITHUB_OUTPUT set, written there for later jobs.
//   node scripts/release/release.ts describe --target T --package FILE --out DIR --gelato bundled|left-out
//                                            [--smoke passed|not-run] [--built-on TEXT] [--app Loge.app] [--signing S]
//       One platform's package under its release name, with meta.json: checksum, signature, test.
//   node scripts/release/release.ts assemble --in DIR --out DIR [--version V] [--commit SHA] [--base URL] [--source FILE]
//                                            [--sources DIR] [--docker-digest sha256:…] [--job TARGET=RESULT]… [--missing ID=REASON]…
//                                            [--require-signed] [--require-all] [--attested] [--dry-run]
//       The release folder: the packages found under --in, SHA256SUMS, loge-release.json, RELEASE_NOTES.md; then verify.
//   node scripts/release/release.ts verify DIR
//   node scripts/release/release.ts signature DIR [--keys FILE]
//       Whether Loge Desktop would take the release in DIR as an update: loge-release.json.minisig, made by a person with
//       the minisign program, against the keys in scripts/desktop/update.json.
//   node scripts/release/release.ts build-name TARGET
//       The file name scripts/desktop/build.ts gives the package (scripts/desktop/names.ts).
//   node scripts/release/release.ts dry-run [--build-linux] [--smoke] [--deb FILE] [--dmg FILE] [--setup FILE]
//                                           [--prebuilt-gelato bundled|left-out] [--docker] [--cache DIR] [--out DIR]
//       Everything on this computer, nothing published: see docs/release.md.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildName, packageVersion, releaseName, sourceName, TARGETS, type Target } from "../desktop/names.ts";
import {
  assemble,
  channelOf,
  codesignStatus,
  DEFAULT_BASE,
  debSignature,
  MANIFEST,
  NOTES,
  notes,
  type PackageMeta,
  PLATFORMS,
  peSignature,
  type Signing,
  SUMS,
  sha256File,
  signatureProblem,
  sums,
  VERSION,
  verify,
} from "./manifest.ts";
import type { Components, NpmSources } from "./sources.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const pinned = () => (JSON.parse(readFileSync(join(root, "versions.json"), "utf8")) as { loge: string }).loge;
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const say = (m: string) => console.log(m);
function run(cmd: string, args: string[], opts: { cwd?: string } = {}): void {
  say(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd: opts.cwd ?? root, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} ended with ${r.status ?? r.signal}`);
}

/**
 * Loge's version for a ref: a tag must be the version in versions.json. Only a pushed tag publishes; anything else,
 * also "Run workflow" on a tag, is a dry run of that version.
 */
export function versionFor(ref: string, event: string, loge: string) {
  if (!VERSION.test(loge)) throw new Error(`versions.json: "${loge}" is not a version`);
  const tag = /^refs\/tags\/v(.+)$/.exec(ref)?.[1];
  if (tag !== undefined && tag !== loge) throw new Error(`tag v${tag}, but versions.json says ${loge}`);
  return { version: loge, tag: `v${loge}`, channel: channelOf(loge), publish: tag !== undefined && event === "push" };
}

/** The desktop targets asked for ("linux-x64, macos-arm64"), as a list without spaces; an unknown one is an error. */
export function platformsFor(list: string): string {
  const asked = list
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const unknown = asked.filter((p) => !isTarget(p));
  if (unknown.length)
    throw new Error(`no such desktop target: ${unknown.join(", ")} (there are ${TARGETS.join(", ")})`);
  return [...new Set(asked)].join(",");
}

/**
 * The folder a command replaces: absent, empty, or one it made itself (`made` says how it recognises that). Anything
 * else is refused rather than deleted, and so is a folder that holds the input.
 */
export function replaceable(out: string, made: (entries: string[]) => boolean, input?: string): void {
  if (input && `${resolve(input)}/`.startsWith(`${resolve(out)}/`)) throw new Error(`${out} holds the input ${input}`);
  if (!existsSync(out)) return;
  const entries = readdirSync(out);
  if (entries.length && !made(entries))
    throw new Error(`${out} is not empty and not made by release.ts; not deleting it`);
}
const releaseFolder = (entries: string[]) => entries.includes(MANIFEST) || entries.includes(SUMS);
const dryRunFolder = (entries: string[]) => entries.every((e) => e === "in" || /^v\d/.test(e));

function placed(from: string, to: string): void {
  if (resolve(from) === resolve(to)) return;
  rmSync(to, { force: true });
  try {
    linkSync(from, to);
  } catch {
    copyFileSync(from, to);
  }
}

export interface Describe {
  target: Target;
  pkg: string;
  out: string;
  version: string;
  gelato: PackageMeta["gelato"];
  smoke: PackageMeta["smoke"];
  builtOn: string;
  app?: string;
  signing?: Signing["status"];
}

/** A package under its release name, and what is known about it in meta.json next to it. */
export async function describe(d: Describe): Promise<PackageMeta> {
  const file = releaseName(d.target, d.version);
  mkdirSync(d.out, { recursive: true });
  const to = join(d.out, file);
  placed(d.pkg, to);
  const format = PLATFORMS[d.target].format;
  let signing: Signing;
  if (format === "exe") signing = peSignature(to);
  else if (format === "deb") signing = debSignature(to);
  else if (d.app) {
    // -dvv: with one "v" less it does not say who signed. codesign writes what it found to standard error, and fails for an unsigned app
    const r = spawnSync("codesign", ["-dvv", d.app], { encoding: "utf8" });
    signing = codesignStatus(`${r.stdout}${r.stderr}`);
    // Apple's ticket is stapled to the disk image, not to the app in it
    if (signing.status === "signed") {
      const stapled = spawnSync("xcrun", ["stapler", "validate", to], { encoding: "utf8" }).status === 0;
      signing = {
        ...signing,
        detail: `${signing.detail}, ${stapled ? "notarised (ticket stapled)" : "not notarised"}`,
      };
    }
  } else if (d.signing === "ad-hoc")
    // what build.ts does (codesign --sign -), taken from the caller because this computer cannot look inside a .dmg
    signing = { status: "ad-hoc", detail: "ad hoc signature (as built by scripts/desktop/build.ts), not notarised" };
  else throw new Error(`${d.target}: --app Loge.app (on a Mac) or --signing ad-hoc is needed`);
  if (d.signing && d.signing !== signing.status)
    throw new Error(`${d.target}: --signing ${d.signing}, but the package is ${signing.status}`);
  const meta: PackageMeta = {
    target: d.target,
    file,
    version: d.version,
    packageVersion: packageVersion(d.version),
    sha256: await sha256File(to),
    signing,
    smoke: d.smoke,
    builtOn: d.builtOn,
    gelato: d.gelato,
  };
  writeFileSync(join(d.out, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  say(`${d.target}: ${file} ${meta.sha256} (${signing.status}, smoke ${d.smoke})`);
  return meta;
}

/** meta.json files one or two folders below `dir`, as actions/download-artifact puts each artifact in a folder. */
function findMetas(dir: string): { meta: PackageMeta; dir: string }[] {
  const found: { meta: PackageMeta; dir: string }[] = [];
  const visit = (d: string, depth: number) => {
    if (existsSync(join(d, "meta.json")))
      found.push({ meta: JSON.parse(readFileSync(join(d, "meta.json"), "utf8")) as PackageMeta, dir: d });
    if (depth < 2)
      for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) visit(join(d, e.name), depth + 1);
  };
  if (existsSync(dir)) visit(dir, 0);
  return found;
}

/** What changed: docs/releases/<version>.md when it was written, otherwise the commits since the last release tag. */
function changesFor(version: string): string {
  const written = join(root, "docs", "releases", `${version}.md`);
  if (existsSync(written)) return readFileSync(written, "utf8");
  let previous = "";
  try {
    previous = git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", "--exclude", `v${version}`, "HEAD");
  } catch {
    // no earlier tag: everything
  }
  const log = git("log", "--no-merges", "--format=- %s", ...(previous ? [`${previous}..HEAD`] : ["-50"]));
  return `${previous ? `Since ${previous}:\n\n` : ""}${log}`;
}

const JOB_REASONS: Record<string, string> = {
  failure: "its build or test failed in this run, so nothing was published for it",
  cancelled: "its job was cancelled in this run",
  skipped: "not built in this run",
};

export interface AssembleArgs {
  in: string;
  /** Targets whose job succeeded: their package must be there. */
  succeeded?: string[];
  /** Every desktop target must have its package (a tag, docs/release.md "A release without a package"). */
  requireAll?: boolean;
  out: string;
  version: string;
  commit: string;
  base: string;
  source?: string;
  /** what scripts/release/sources.ts fetched */
  sources?: string;
  dockerDigest?: string;
  dockerPlatforms: string[];
  missing: Record<string, string>;
  requireSigned: boolean;
  /** GitHub's build provenance will be attested for every file (a public repository). */
  attested: boolean;
  dryRun: boolean;
  changes?: string;
}

/** The pins the sources are checked against. */
function pins(): { components: Components; npm: NpmSources } {
  const read = (f: string) => JSON.parse(readFileSync(join(root, "scripts/desktop", f), "utf8"));
  return { components: read("components.json") as Components, npm: read("npm-sources.json") as NpmSources };
}

export async function assembleRelease(a: AssembleArgs): Promise<void> {
  const metas = findMetas(a.in);
  const lost = (a.succeeded ?? []).filter((t) => !metas.some((m) => m.meta.target === t));
  if (lost.length) throw new Error(`the job succeeded, but its package is not under ${a.in}: ${lost.join(", ")}`);
  const absent = TARGETS.filter((t) => !metas.some((m) => m.meta.target === t));
  if (a.requireAll && absent.length)
    throw new Error(
      `a release needs every desktop package; missing: ${absent.map((t) => `${t} (${a.missing[t] ?? "not built"})`).join(", ")}`,
    );
  const changes = a.changes ?? changesFor(a.version);
  const { manifest, files } = await assemble({
    version: a.version,
    commit: a.commit,
    dryRun: a.dryRun,
    base: a.base,
    metas,
    source: a.source,
    sources: a.sources,
    pins: a.sources ? pins() : undefined,
    docker: a.dockerDigest ? { digest: a.dockerDigest, platforms: a.dockerPlatforms } : undefined,
    missing: a.missing,
    requireSigned: a.requireSigned,
    attested: a.attested,
    changes,
  });
  replaceable(a.out, releaseFolder, a.in);
  rmSync(a.out, { recursive: true, force: true });
  mkdirSync(a.out, { recursive: true });
  for (const [name, from] of files) placed(from, join(a.out, name));
  writeFileSync(join(a.out, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(a.out, NOTES), notes(manifest, changes));
  const entries: [string, string][] = [];
  for (const f of readdirSync(a.out)) entries.push([f, await sha256File(join(a.out, f))]);
  writeFileSync(join(a.out, SUMS), sums(entries));
  const bad = await verify(a.out);
  if (bad.length) throw new Error(`the release folder is not right:\n  ${bad.join("\n  ")}`);
  say(`\n${a.out}${a.dryRun ? " (dry run)" : ""}:`);
  for (const p of manifest.packages) say(`  + ${p.id}${"file" in p ? `  ${p.file}` : `  ${p.pull}`}`);
  for (const u of manifest.unavailable) say(`  - ${u.id}: ${u.reason}`);
}

/** TARGET=RESULT of the platform jobs (needs.<job>.result) as reasons for what is missing. */
export function reasons(jobs: string[], missing: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const j of jobs) {
    const [id = "", result = ""] = j.split("=");
    if (result !== "success") out[id] = JOB_REASONS[result] ?? `its job ended with "${result}"`;
  }
  for (const m of missing) {
    const at = m.indexOf("=");
    if (at > 0) out[m.slice(0, at)] = m.slice(at + 1);
  }
  return out;
}

const isTarget = (t: string): t is Target => (TARGETS as readonly string[]).includes(t);

async function dryRun(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: "string", default: join(root, "dist", "release-dry") },
      cache: { type: "string" },
      "build-linux": { type: "boolean", default: false },
      smoke: { type: "boolean", default: false },
      deb: { type: "string" },
      dmg: { type: "string" },
      setup: { type: "string" },
      "prebuilt-gelato": { type: "string", default: "bundled" },
      docker: { type: "boolean", default: false },
    },
  });
  const version = pinned();
  const out = resolve(values.out);
  const stage = join(out, "in");
  replaceable(out, dryRunFolder);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const dirty = git("status", "--porcelain") !== "";
  const commit = `${git("rev-parse", "HEAD")}${dirty ? " (with uncommitted changes)" : ""}`;
  const missing: Record<string, string> = {};
  const prebuiltGelato = values["prebuilt-gelato"] === "left-out" ? "left out" : "bundled";

  // Loge's own source, as the release carries it: what is committed, not the working tree
  const source = join(stage, sourceName(version));
  run("git", ["archive", "--format=tar.gz", `--prefix=loge-${version}/`, "-o", source, "HEAD"]);

  let deb = values.deb ? resolve(values.deb) : undefined;
  let gelato: PackageMeta["gelato"] = prebuiltGelato;
  if (values["build-linux"]) {
    const out = join(root, "dist", "desktop");
    run("node", [
      join(root, "scripts/desktop/build.ts"),
      "--out",
      out,
      "--without-gelato",
      ...(values.cache ? ["--cache", resolve(values.cache)] : []),
    ]);
    deb = join(out, buildName("linux-x64", version));
    gelato = "left out";
  } else if (deb) {
    const list = execFileSync("dpkg-deb", ["-c", deb], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    gelato = /\/runtime\/gelato\//.test(list) ? "bundled" : "left out";
  }
  if (deb) {
    let smoke: PackageMeta["smoke"] = "not run";
    if (values.smoke) {
      // the package as it installs: unpacked, the launcher of /opt/loge-desktop
      const unpacked = mkdtempSync(join(tmpdir(), "loge-release-deb-"));
      try {
        run("dpkg-deb", ["-x", deb, unpacked]);
        run("node", [join(root, "scripts/desktop/smoke.ts"), join(unpacked, "opt", "loge-desktop")]);
        smoke = "passed";
      } finally {
        rmSync(unpacked, { recursive: true, force: true });
      }
    }
    await describe({
      target: "linux-x64",
      pkg: deb,
      out: join(stage, "desktop-linux-x64"),
      version,
      gelato,
      smoke,
      builtOn: "this computer (dry run)",
    });
  } else missing["linux-x64"] = "dry run: not built (--build-linux or --deb FILE)";

  if (values.dmg)
    await describe({
      target: "macos-arm64",
      pkg: resolve(values.dmg),
      out: join(stage, "desktop-macos-arm64"),
      version,
      gelato: prebuiltGelato,
      smoke: "not run",
      builtOn: "a Mac (dry run, given as --dmg)",
      signing: "ad-hoc",
    });
  else missing["macos-arm64"] = "dry run: not built (needs a Mac; --dmg FILE takes one built there)";
  if (values.setup)
    await describe({
      target: "windows-x64",
      pkg: resolve(values.setup),
      out: join(stage, "desktop-windows-x64"),
      version,
      gelato: prebuiltGelato,
      smoke: "not run",
      builtOn: "Linux with a Windows for csc (dry run, given as --setup)",
    });
  else missing["windows-x64"] = "dry run: not built (needs a Windows for csc; --setup FILE takes one)";

  if (values.docker) {
    run("docker", ["build", "-t", `loge:${version}-dry`, "."]);
    missing["server-docker"] = `dry run: the image was built here as loge:${version}-dry; nothing was pushed`;
  } else missing["server-docker"] = "dry run: not built (--docker)";

  await assembleRelease({
    in: stage,
    out: join(out, `v${version}`),
    version,
    commit,
    base: DEFAULT_BASE,
    source,
    dockerPlatforms: [],
    missing,
    requireSigned: false,
    attested: false,
    dryRun: true,
  });
}

async function main(): Promise<void> {
  const [cmd = "", ...argv] = process.argv.slice(2);
  if (cmd === "version") {
    const { values } = parseArgs({
      args: argv,
      options: {
        ref: { type: "string" },
        event: { type: "string" },
        platforms: { type: "string" },
        "sign-macos": { type: "string" },
      },
    });
    const v = versionFor(
      values.ref ?? process.env.GITHUB_REF ?? "",
      values.event ?? process.env.GITHUB_EVENT_NAME ?? "",
      pinned(),
    );
    const platforms = platformsFor(values.platforms || TARGETS.join(","));
    // a tag is signed whenever it can be; a dry run only when asked (docs/release.md, "Trying the signature")
    const sign = v.publish || values["sign-macos"] === "true";
    const lines = Object.entries({ ...v, platforms, sign }).map(([k, x]) => `${k}=${x}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
    say(lines.join("\n"));
  } else if (cmd === "describe") {
    const { values } = parseArgs({
      args: argv,
      options: {
        target: { type: "string" },
        package: { type: "string" },
        out: { type: "string" },
        version: { type: "string" },
        gelato: { type: "string" },
        smoke: { type: "string", default: "not-run" },
        "built-on": { type: "string", default: "unknown" },
        app: { type: "string" },
        signing: { type: "string" },
      },
    });
    const { target = "", package: pkg, out, gelato } = values;
    if (!isTarget(target) || !pkg || !out) throw new Error("describe: --target, --package and --out are needed");
    if (gelato !== "bundled" && gelato !== "left-out") throw new Error("describe: --gelato bundled|left-out");
    if (values.signing && !["signed", "ad-hoc", "unsigned"].includes(values.signing))
      throw new Error(`describe: --signing ${values.signing}`);
    await describe({
      target,
      pkg: resolve(pkg),
      out: resolve(out),
      version: values.version ?? pinned(),
      gelato: gelato === "bundled" ? "bundled" : "left out",
      smoke: values.smoke === "passed" ? "passed" : "not run",
      builtOn: values["built-on"],
      app: values.app,
      signing: values.signing as Signing["status"] | undefined,
    });
  } else if (cmd === "assemble") {
    const { values } = parseArgs({
      args: argv,
      options: {
        in: { type: "string" },
        out: { type: "string" },
        version: { type: "string" },
        commit: { type: "string" },
        base: { type: "string", default: DEFAULT_BASE },
        source: { type: "string" },
        sources: { type: "string" },
        "docker-digest": { type: "string" },
        "docker-platforms": { type: "string", default: "linux/amd64" },
        job: { type: "string", multiple: true, default: [] },
        missing: { type: "string", multiple: true, default: [] },
        "require-signed": { type: "boolean", default: false },
        "require-all": { type: "boolean", default: false },
        attested: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
      },
    });
    if (!values.in || !values.out) throw new Error("assemble: --in and --out are needed");
    await assembleRelease({
      in: resolve(values.in),
      out: resolve(values.out),
      version: values.version ?? pinned(),
      commit: values.commit ?? git("rev-parse", "HEAD"),
      base: values.base,
      source: values.source ? resolve(values.source) : undefined,
      sources: values.sources ? resolve(values.sources) : undefined,
      dockerDigest: values["docker-digest"] || undefined,
      dockerPlatforms: values["docker-platforms"].split(",").filter(Boolean),
      missing: reasons(values.job, values.missing),
      succeeded: values.job.filter((j) => j.endsWith("=success")).map((j) => j.slice(0, j.indexOf("="))),
      requireSigned: values["require-signed"],
      requireAll: values["require-all"],
      attested: values.attested,
      dryRun: values["dry-run"],
    });
  } else if (cmd === "verify") {
    const dir = resolve(argv[0] ?? "");
    if (!argv[0] || !statSync(dir).isDirectory()) throw new Error("verify DIR");
    const bad = await verify(dir);
    for (const b of bad) console.error(`not ok: ${b}`);
    if (bad.length) process.exit(1);
    say(`ok: ${dir}`);
  } else if (cmd === "signature") {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { keys: { type: "string", default: join(root, "scripts", "desktop", "update.json") } },
    });
    const dir = resolve(positionals[0] ?? "");
    if (!positionals[0]) throw new Error("signature DIR");
    const { keys } = JSON.parse(readFileSync(values.keys, "utf8")) as { keys: string[] };
    const bad = [...(await verify(dir)), signatureProblem(dir, keys)].filter((b) => b !== undefined);
    for (const b of bad) console.error(`not ok: ${b}`);
    if (bad.length) process.exit(1);
    say(`ok: Loge Desktop takes ${dir} as an update`);
  } else if (cmd === "build-name") {
    const [target = ""] = argv;
    if (!isTarget(target)) throw new Error(`build-name ${TARGETS.join("|")}`);
    say(buildName(target, pinned()));
  } else if (cmd === "dry-run") await dryRun(argv);
  else throw new Error(`release.ts version|describe|assemble|verify|signature|dry-run (not "${cmd}")`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
