// Old images: every release pins new ones, and the ones before stay on the host. Loge removes only what it pulled itself
// (an image that was there already may be somebody else's), and nothing a way back could need. See docs/updates.md.
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { versions } from "./catalog.ts";
import { type Docker, DockerError } from "./docker.ts";
import { writeDurable } from "./fsutil.ts";
import type { PullProgress } from "./progress.ts";
import { ensureImage } from "./storage.ts";

/**
 * Image name → id, for each image Loge pulled. Next to the copies and not in state.json: a rollback puts that back, but
 * the images it pulled since are still on the host. An export leaves it out, too: it is about this host.
 */
type Pulled = Record<string, string>;
const listPath = (dataDir: string) => join(dataDir, "update", "images.json");

function readPulled(dataDir: string): Pulled {
  try {
    const v: unknown = JSON.parse(readFileSync(listPath(dataDir), "utf8"));
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Pulled) : {};
  } catch {
    return {}; // none yet, or damaged: what is not known to be Loge's stays
  }
}
function writePulled(dataDir: string, pulled: Pulled): void {
  mkdirSync(join(dataDir, "update"), { recursive: true });
  writeDurable(listPath(dataDir), JSON.stringify(pulled, null, 1), 0o600);
}

/** `ensureImage`, and a note when Loge had to pull it. Without the note the image is just never removed. */
export async function pullOwn(
  docker: Docker,
  dataDir: string,
  ref: string,
  log?: (m: string) => void,
  progress?: PullProgress,
): Promise<void> {
  if (await docker.hasImage(ref)) return;
  await ensureImage(docker, ref, log, undefined, progress);
  try {
    const { Id } = await docker.call<{ Id: string }>("GET", `/images/${encodeURIComponent(ref)}/json`);
    writePulled(dataDir, { ...readPulled(dataDir), [ref]: Id });
  } catch (e) {
    log?.(`${ref} not noted for a later clean-up: ${(e as Error).message}`);
  }
}

/** What the copies in /data/update belong to: the images its services ran on, and the release. Throws when one does not tell. */
function neededByCopies(dataDir: string): { refs: string[]; releases: string[] } {
  const refs: string[] = [];
  const releases: string[] = [];
  const dir = join(dataDir, "update");
  if (!existsSync(dir)) return { refs, releases };
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    // one that was cut short while it was made or removed: no way back leads there (src/update-copy.ts)
    if (/\.(part|dropped)$/.test(e.name)) continue;
    if (!e.isDirectory() || !existsSync(join(dir, e.name, "data"))) continue;
    const state = JSON.parse(readFileSync(join(dir, e.name, "data", "state.json"), "utf8")) as Record<string, unknown>;
    const ran = Object.entries(state).flatMap(([k, v]) => (/^image\./.test(k) && typeof v === "string" ? [v] : []));
    const release = state["loge.release"];
    if (!ran.length || typeof release !== "string") throw new Error(`update/${e.name} does not say what it ran on`);
    refs.push(...ran);
    releases.push(release);
  }
  return { refs, releases };
}

export interface Pruned {
  removed: string[];
  /** as Docker counts them: layers that other images share are in it, too */
  bytes: number;
}

/**
 * Remove the images Loge pulled that nothing needs any more. Call it under the run lock, after an Apply without failures
 * and with no update open. `keep`: more names that stay (the release on offer, the one to roll back to).
 */
export async function pruneImages(docker: Docker, dataDir: string, keep: (string | undefined)[]): Promise<Pruned> {
  const out: Pruned = { removed: [], bytes: 0 };
  const pulled = readPulled(dataDir);
  if (!Object.keys(pulled).length) return out;
  const copies = neededByCopies(dataDir);
  const refs = new Set([...Object.values(versions.images), ...copies.refs, ...keep]);
  const releases = new Set([versions.loge, ...copies.releases]);
  const images = await docker.listImages();
  // after the list of images: a container made in between is seen
  const used = new Set((await docker.listContainers()).flatMap((c) => [c.Image, c.ImageID]));

  const gone = new Set<string>();
  for (const [ref, id] of Object.entries(pulled)) {
    const image = images.find((i) => i.RepoTags?.includes(ref));
    if (!image) {
      gone.add(ref); // removed by somebody else
      continue;
    }
    const tags = image.RepoTags ?? [];
    // another image under the same name, or one that got another name: not only Loge's any more
    if (image.Id !== id || tags.some((t) => pulled[t] !== id)) continue;
    if (used.has(image.Id) || tags.some((t) => used.has(t) || refs.has(t))) continue;
    // Loge's own image of a release that a copy belongs to, whatever repository it came from
    if (copies.refs.includes(image.Id) || releases.has(ref.slice(ref.lastIndexOf(":") + 1))) continue;
    try {
      await docker.removeImage(ref);
    } catch (e) {
      if (e instanceof DockerError && e.status === 409) continue; // in use after all
      throw e;
    }
    gone.add(ref);
    out.removed.push(ref);
    out.bytes += image.Size;
  }
  // read again: the daily release check may have noted one meanwhile
  if (gone.size)
    writePulled(dataDir, Object.fromEntries(Object.entries(readPulled(dataDir)).filter(([ref]) => !gone.has(ref))));
  return out;
}
