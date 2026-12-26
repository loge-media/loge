// Signs the manifest of a draft release for Loge Desktop's updates and uploads the signature (docs/release.md, "The
// updates' signature"). Run by the person who keeps the update key, on their own computer:
//
//   node scripts/release/sign-draft.ts vX.Y.Z --key PATH/loge-ed25519.key [--keys scripts/desktop/update.json]
//
// It downloads the draft into a new folder, checks it as release.ts verify does, that it is no dry run and that it was
// built from the tag's commit, shows what would be signed and asks. minisign signs (it asks for the key's password
// itself); the signature is checked against the keys Loge Desktop knows. It asks again before it uploads
// loge-release.json.minisig to the draft. It never publishes, and the key is only read by minisign, never copied.
// In CI it refuses to run: the key does not belong there.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { MANIFEST, type Manifest, REPO, SIGNATURE, signatureProblem, VERSION, verify } from "./manifest.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** What is wrong with a downloaded draft before it may be signed; empty when nothing is. */
export async function draftProblems(dir: string, tag: string, tagCommit: string): Promise<string[]> {
  const bad = await verify(dir);
  if (!existsSync(join(dir, MANIFEST))) return bad;
  const m = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Manifest;
  if (m.dryRun) bad.push(`${MANIFEST} is of a dry run: its files were never meant to be published`);
  if (m.tag !== tag) bad.push(`${MANIFEST} is of ${m.tag}, not of ${tag}`);
  if (m.commit !== tagCommit) bad.push(`${MANIFEST} was built from ${m.commit}, the tag ${tag} is ${tagCommit}`);
  if (!m.packages.some((p) => p.edition === "desktop")) bad.push("no Loge Desktop package in it");
  return bad;
}

/** The lines a person reads before signing. */
export function summary(m: Manifest): string[] {
  const lines = [`Loge ${m.version} (${m.channel}), commit ${m.commit.slice(0, 12)}, made ${m.created}`];
  for (const p of m.packages)
    lines.push(
      p.edition === "desktop"
        ? `  ${p.file}: ${p.signing.status} (${p.signing.detail}), smoke test ${p.smoke}`
        : `  ${p.id}`,
    );
  for (const u of m.unavailable) lines.push(`  not in it: ${u.label}: ${u.reason}`);
  for (const b of m.blockers) lines.push(`  open: ${b}`);
  lines.push(m.attested ? "  attested by GitHub" : "  not attested");
  return lines;
}

/** Refuses a key inside a checkout of this repository: one `git add .` away from GitHub. */
export function keyProblem(key: string, checkouts: readonly string[]): string | undefined {
  if (!existsSync(key) || !statSync(key).isFile()) return `no key file at ${key}`;
  const real = realpathSync(key);
  for (const c of checkouts) {
    if (!existsSync(c)) continue;
    const rel = relative(realpathSync(c), real);
    if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
      return `the key lies in a checkout of the repository (${c}): keep it outside`;
  }
  return undefined;
}

/** This checkout and every worktree of it. */
function checkouts(): string[] {
  const r = spawnSync("git", ["-C", root, "worktree", "list", "--porcelain"], { encoding: "utf8" });
  const listed = (r.stdout ?? "").split("\n").flatMap((l) => (l.startsWith("worktree ") ? [l.slice(9)] : []));
  return [root, ...listed];
}

/** One question, with the terminal given back before anything else reads it (minisign asks for the password). */
async function ask(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Ctrl-C at a question reaches readline, not the process: it is a no
  const no = new Promise<string>((done) => {
    rl.once("SIGINT", () => done(""));
    rl.once("close", () => done(""));
  });
  try {
    return (await Promise.race([rl.question(question), no])) === "yes";
  } finally {
    rl.close();
  }
}

function run(cmd: string, args: string[], quiet = true): string {
  const r = spawnSync(cmd, args, { encoding: "utf8", stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit" });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed${quiet ? `: ${r.stderr.trim()}` : ""}`);
  return (r.stdout ?? "").trim();
}

async function main() {
  if (process.env.CI || process.env.GITHUB_ACTIONS)
    throw new Error("sign-draft.ts is for the computer where the update key is, never for CI");
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      key: { type: "string" },
      keys: { type: "string", default: join(root, "scripts", "desktop", "update.json") },
      repo: { type: "string", default: REPO },
    },
  });
  const tag = positionals[0] ?? "";
  if (!/^v/.test(tag) || !VERSION.test(tag.slice(1)) || !values.key)
    throw new Error("usage: node scripts/release/sign-draft.ts vX.Y.Z --key PATH/loge-ed25519.key");
  const key = resolve(values.key);
  const problem = keyProblem(key, checkouts());
  if (problem) throw new Error(problem);
  if (!process.stdin.isTTY) throw new Error("this asks before it signs and uploads: run it in a terminal");
  const repo = values.repo;
  const { keys } = JSON.parse(readFileSync(values.keys, "utf8")) as { keys: string[] };
  run("minisign", ["-v"]);

  const isDraft = () => run("gh", ["release", "view", tag, "-R", repo, "--json", "isDraft", "-q", ".isDraft"]);
  const assets = () =>
    run("gh", [
      "release",
      "view",
      tag,
      "-R",
      repo,
      "--json",
      "assets",
      "-q",
      '.assets[] | "\\(.name) \\(.size) \\(.updatedAt)"',
    ])
      .split("\n")
      .filter((l) => !l.startsWith(`${SIGNATURE} `))
      .sort()
      .join("\n");
  if (isDraft() !== "true") throw new Error(`${tag} is not a draft: a published release is not signed afterwards`);
  const tagCommit = run("gh", ["api", `repos/${repo}/commits/${tag}`, "-q", ".sha"]);
  const before = assets();

  const dir = mkdtempSync(join(tmpdir(), `loge-${tag}-`));
  const gone = () => rmSync(dir, { recursive: true, force: true });
  process.once("SIGINT", () => {
    gone();
    process.exit(130);
  });
  try {
    console.log(`downloading the draft ${tag} to ${dir}`);
    run("gh", ["release", "download", tag, "-R", repo, "-D", dir]);
    // made for a manifest of an earlier run, perhaps; it is made again here
    rmSync(join(dir, SIGNATURE), { force: true });
    const bad = await draftProblems(dir, tag, tagCommit);
    if (bad.length) throw new Error(`not signed:\n${bad.map((b) => `  ${b}`).join("\n")}`);
    const m = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Manifest;
    console.log(summary(m).join("\n"));
    if (!(await ask(`\nSign ${MANIFEST} of ${tag} for updates? Type yes: `))) throw new Error("nothing was signed");
    run("minisign", ["-S", "-s", key, "-m", join(dir, MANIFEST), "-t", `loge ${m.version}`], false);
    const wrong = signatureProblem(dir, keys);
    if (wrong) throw new Error(`the signature is not one Loge Desktop takes: ${wrong}`);
    console.log("ok: Loge Desktop takes this signature");
    if (!(await ask(`Upload ${SIGNATURE} to the draft ${tag}? Type yes: `))) throw new Error("nothing was uploaded");
    // a run again for the tag while this one waited replaces the manifest: then this signature is of the old one
    if (isDraft() !== "true") throw new Error(`${tag} is no longer a draft; nothing was uploaded`);
    if (assets() !== before) throw new Error(`the draft's files changed meanwhile; nothing was uploaded, start again`);
    run("gh", ["release", "upload", tag, "-R", repo, "--clobber", join(dir, SIGNATURE)]);
    // its own name now, without the warning release.yml gave the draft (unsignedTitle)
    run("gh", ["release", "edit", tag, "-R", repo, "--title", `Loge ${m.version}`]);
    console.log(`uploaded. ${tag} is still a draft: read it on GitHub and press "Publish" yourself.`);
  } finally {
    gone();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main().catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
