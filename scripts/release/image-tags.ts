// Which tags of the server image move, and when (docs/release.md, "Image tags").
//
//   node scripts/release/image-tags.ts ci
//       For ci.yml's image job: the tag of this build, to $GITHUB_OUTPUT as list=… : :<sha>, nothing an installed Loge
//       would offer as an update.
//   node scripts/release/image-tags.ts latest
//       For ci.yml's latest job, after master's image is pushed: digest=… of the newest commit on master that has an
//       image, and tags=… that move to it: :edge, and :latest while no release has its image yet, so that it follows
//       master until the first release, and stops when that release's :X.Y.Z exists.
//   node scripts/release/image-tags.ts publish --tag vX.Y.Z --dir DIR
//       For publish.yml, once a person pressed "Publish": DIR holds the release's loge-release.json and its .minisig.
//       Checks the signature as Loge Desktop would, takes the image's digest from the manifest and writes digest=… and
//       tags=… (:X.Y.Z, and :latest for the newest stable release).
//   node scripts/release/image-tags.ts signed --tag vX.Y.Z --dir DIR
//       For publish.yml's first job: whether DIR's loge-release.json is of that tag and has a .minisig Loge Desktop
//       takes; exit code 3 and the reason on stderr when not (1: the check itself failed).
//
// An installed Loge offers every X.Y.Z tag of its image as an update (src/releases.ts): such a tag must not exist
// before its release is published, signed and read by a person.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { IMAGE, MANIFEST, type Manifest, signatureProblem, VERSION } from "./manifest.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STABLE = /^\d+\.\d+\.\d+$/;

export interface CiBuild {
  ref: string;
  sha: string;
  /** versions.json's loge */
  pinned: string;
}

/** The tag ci.yml gives the image it builds; it pushes it only for master and a tag's release run. */
export function ciTags(b: CiBuild): string[] {
  if (!/^[0-9a-f]{40}$/.test(b.sha)) throw new Error(`not a commit: ${b.sha}`);
  if (b.ref.startsWith("refs/tags/v")) {
    const v = b.ref.slice("refs/tags/v".length);
    if (v !== b.pinned) throw new Error(`tag v${v}, but versions.json says ${b.pinned}`);
    // :X.Y.Z only once the release is published (publish.yml); until then the digest is in the draft's manifest
  }
  return [`${IMAGE}:${b.sha}`];
}

/**
 * Whether master's image becomes :latest: until GitHub's latest release (published, not a pre-release) has its own
 * :X.Y.Z. Not the release alone: if its publish.yml failed, :latest stays with master rather than with nothing new.
 */
export function masterIsLatest(latestRelease: string | undefined, releaseImage: string | undefined): boolean {
  if (latestRelease === undefined) return true;
  if (!/^v\d+\.\d+\.\d+$/.test(latestRelease)) throw new Error(`GitHub's latest release is ${latestRelease}`);
  return releaseImage === undefined;
}

export interface Commit {
  sha: string;
  parents: { sha: string }[];
}

/**
 * The image of the newest commit on master that has one. Not the image of the run that asks: runs of merges in quick
 * succession end in any order, and GitHub drops a waiting job for one that comes later, also when that one is of an
 * older commit. `commits` is master as GitHub lists it, newest first, with the commits of merged branches in between.
 */
export function newestImage(
  commits: Commit[],
  imageOf: (sha: string) => string | undefined,
): { sha: string; digest: string } {
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  // a merge's first parent is master before it
  for (let c = commits[0]; c; c = bySha.get(c.parents[0]?.sha ?? "")) {
    const digest = imageOf(c.sha);
    if (digest) return { sha: c.sha, digest };
  }
  throw new Error(`none of master's last ${commits.length} commits has an image`);
}

const parts = (v: string) => v.split(".").map(Number);
/** a is a higher X.Y.Z than b */
export const newer = (a: string, b: string) => {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

export interface Publishing {
  tag: string;
  /** the release's manifest, as published */
  manifest: Manifest;
  /** what Loge Desktop's check says of its signature; undefined when it would take the release */
  signature: string | undefined;
  /** versions of the other published releases */
  published: string[];
  /** the digest :X.Y.Z points to already, if it exists */
  existing?: string;
}

/** The exit code of `signed` for a release that is not signed for updates; 1 is a failure of the check itself. */
export const NOT_SIGNED = 3;

/** Why the release `tag` with its files in `dir` is not signed for updates; undefined when it is (publish.yml, signed). */
export function unsignedFor(tag: string, dir: string, keys: string[]): string | undefined {
  if (!existsSync(join(dir, MANIFEST))) return `${MANIFEST} is missing`;
  const problem = signatureProblem(dir, keys);
  if (problem) return problem;
  // a manifest that was signed for another release, copied over
  const m = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Manifest;
  return m.tag === tag ? undefined : `${MANIFEST} is of ${m.tag}, not of ${tag}`;
}

/** What publish.yml tags, by digest; throws for what must not get a tag a server would offer. */
export function publishTags(p: Publishing): { digest: string; tags: string[] } {
  const m = p.manifest;
  if (m.dryRun) throw new Error(`${MANIFEST} is of a dry run`);
  if (m.tag !== p.tag || !VERSION.test(m.version)) throw new Error(`${MANIFEST} is of ${m.tag}, not of ${p.tag}`);
  if (p.signature) throw new Error(`the release is not signed for updates: ${p.signature}`);
  // what kept the draft from being complete keeps its image from servers too: the sources of Loge Desktop's programs
  if (m.blockers?.length) throw new Error(`the release still lists what is open: ${m.blockers.join("; ")}`);
  if (m.packages.some((x) => x.edition === "desktop") && !m.sources?.length)
    throw new Error("the release has Loge Desktop packages without their sources");
  const image = m.packages.find((x) => x.id === "server-docker");
  if (!image || !("digest" in image)) throw new Error("the release has no server image");
  if (!/^sha256:[0-9a-f]{64}$/.test(image.digest)) throw new Error(`not an image digest: ${image.digest}`);
  if (p.existing && p.existing !== image.digest)
    throw new Error(
      `${IMAGE}:${m.version} is ${p.existing} already, not ${image.digest}: a version's image never changes`,
    );
  const tags = [`${IMAGE}:${m.version}`];
  // a pre-release keeps its own tag only; :latest is the newest stable one, also when an older one is fixed later
  if (STABLE.test(m.version) && !p.published.filter((v) => STABLE.test(v)).some((v) => newer(v, m.version)))
    tags.push(`${IMAGE}:latest`);
  return { digest: image.digest, tags };
}

function gh(args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync("gh", args, { encoding: "utf8" });
  if (r.error) throw r.error;
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

/** The digest a tag points to; undefined only when the registry says it does not exist, an error otherwise. */
export function digestOf(ref: string, run = spawnSync): string | undefined {
  const r = run("docker", ["buildx", "imagetools", "inspect", ref, "--format", "{{json .Manifest}}"], {
    encoding: "utf8",
  });
  if (r.error) throw r.error;
  if (r.status === 0) {
    const digest = (JSON.parse(String(r.stdout)) as { digest?: string }).digest ?? "";
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${ref}: no digest in ${r.stdout}`);
    return digest;
  }
  const err = String(r.stderr ?? "").trim();
  if (err.endsWith(`${ref}: not found`)) return undefined;
  throw new Error(`${ref}: ${err}`);
}

function output(lines: Record<string, string>) {
  const text = Object.entries(lines).map(([k, v]) => `${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${text.join("\n")}\n`);
  console.log(text.join("\n"));
}

async function main() {
  const [cmd = "", ...argv] = process.argv.slice(2);
  const repo = process.env.GITHUB_REPOSITORY ?? "loge-media/loge";
  if (cmd === "ci") {
    const tags = ciTags({
      ref: process.env.GITHUB_REF ?? "",
      sha: process.env.GITHUB_SHA ?? "",
      pinned: (JSON.parse(readFileSync(join(root, "versions.json"), "utf8")) as { loge: string }).loge,
    });
    output({ list: tags.join(",") });
  } else if (cmd === "latest") {
    // 404 while there is none; anything else is an error, not "no release"
    const r = gh(["api", `repos/${repo}/releases/latest`, "-q", ".tag_name"]);
    if (!r.ok && !/HTTP 404/.test(r.err)) throw new Error(`GitHub's latest release: ${r.err}`);
    const release = r.ok ? r.out : undefined;
    const image = release ? digestOf(`${IMAGE}:${release.replace(/^v/, "")}`) : undefined;
    const list = gh(["api", `repos/${repo}/commits?sha=master&per_page=100`]);
    if (!list.ok) throw new Error(`master's commits: ${list.err}`);
    const { sha, digest } = newestImage(JSON.parse(list.out) as Commit[], (c) => digestOf(`${IMAGE}:${c}`));
    console.log(`master's newest image is of ${sha}`);
    output({
      digest,
      tags: [`${IMAGE}:edge`, ...(masterIsLatest(release, image) ? [`${IMAGE}:latest`] : [])].join(" "),
    });
  } else if (cmd === "publish") {
    const { values } = parseArgs({ args: argv, options: { tag: { type: "string" }, dir: { type: "string" } } });
    if (!values.tag || !values.dir) throw new Error("publish --tag vX.Y.Z --dir DIR");
    if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(values.tag)) throw new Error(`not a version tag: ${values.tag}`);
    const dir = resolve(values.dir);
    const { keys } = JSON.parse(readFileSync(join(root, "scripts", "desktop", "update.json"), "utf8")) as {
      keys: string[];
    };
    const manifest = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Manifest;
    const list = gh([
      "api",
      `repos/${repo}/releases`,
      "--paginate",
      "-q",
      ".[] | select(.draft | not) | select(.prerelease | not) | .tag_name",
    ]);
    if (!list.ok) throw new Error("the releases cannot be listed");
    const published = list.out
      .split("\n")
      .filter((t) => t && t !== values.tag)
      .map((t) => t.replace(/^v/, ""));
    const existing = digestOf(`${IMAGE}:${values.tag.replace(/^v/, "")}`);
    const r = publishTags({ tag: values.tag, manifest, signature: signatureProblem(dir, keys), published, existing });
    output({ digest: r.digest, tags: r.tags.join(" ") });
  } else if (cmd === "signed") {
    const { values } = parseArgs({ args: argv, options: { tag: { type: "string" }, dir: { type: "string" } } });
    if (!values.tag || !values.dir) throw new Error("signed --tag vX.Y.Z --dir DIR");
    const { keys } = JSON.parse(readFileSync(join(root, "scripts", "desktop", "update.json"), "utf8")) as {
      keys: string[];
    };
    const problem = unsignedFor(values.tag, resolve(values.dir), keys);
    if (problem) {
      // its own code: publish.yml makes a draft again only for this answer, not for a failure of the check itself
      console.error(problem);
      process.exit(NOT_SIGNED);
    }
    console.log("ok: signed for updates");
  } else throw new Error(`image-tags.ts ci|latest|publish|signed (not "${cmd}")`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main().catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
