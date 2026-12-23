// Asks for the newest release of a channel. What the network says only leads to a manifest; the signed manifest decides.
import {
  type Channel,
  channelOf,
  compare,
  isVersion,
  MANIFEST,
  readRelease,
  SIGNATURE,
  type Signed,
  type Source,
  safeUrl,
} from "./release.ts";

const MANIFEST_MAX = 1024 * 1024;
const LIST_MAX = 8 * 1024 * 1024;
/** A release that is being put together, or whose manifest nobody signed, must not hide the one before it. */
const TRIES = 4;

export interface Found extends Signed {
  bytes: Buffer;
  signature: string;
}

/** undefined for 404: no such file, which for "latest" means no release yet. */
async function get(url: string, max: number, signal: AbortSignal | undefined, fetcher: typeof fetch) {
  const r = await fetcher(safeUrl(url), {
    headers: { "User-Agent": "Loge-Desktop", Accept: "application/json, */*" },
    signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
  });
  if (r.url) safeUrl(r.url);
  if (r.status === 404) {
    await r.body?.cancel();
    return undefined;
  }
  if (!r.ok || !r.body) {
    await r.body?.cancel();
    throw new Error(`${new URL(url).host} answered ${r.status}`);
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const p of r.body) {
    size += p.length;
    if (size > max) throw new Error(`${url} is larger than it can be`);
    parts.push(p);
  }
  return Buffer.concat(parts);
}

/** The newest release of the channel; "beta" includes the stable ones. Undefined: there is none yet. */
export async function newest(
  source: Source,
  channel: Channel,
  o: { signal?: AbortSignal; fetcher?: typeof fetch } = {},
): Promise<Found | undefined> {
  const fetcher = o.fetcher ?? fetch;
  const at = async (base: string, version?: string): Promise<Found | undefined> => {
    const bytes = await get(`${base}/${MANIFEST}`, MANIFEST_MAX, o.signal, fetcher);
    if (!bytes) return undefined;
    const signature = await get(`${base}/${SIGNATURE}`, 4096, o.signal, fetcher);
    if (!signature) throw new Error("the newest release is not signed, so it is not offered");
    const signed = readRelease(bytes, signature.toString("utf8"), source.keys);
    if (version && signed.release.version !== version)
      throw new Error(`the release ${version} has the manifest of ${signed.release.version}`);
    if (channel === "stable" && signed.release.channel !== "stable")
      throw new Error(`${signed.release.version} is a beta, but was given out as the newest stable release`);
    return { ...signed, bytes, signature: signature.toString("utf8") };
  };
  if (channel === "stable") return at(`${source.releases}/latest/download`);

  const list = await get(source.list, LIST_MAX, o.signal, fetcher);
  if (!list) return undefined;
  const all = JSON.parse(list.toString("utf8")) as { tag_name?: unknown; draft?: unknown }[];
  const versions = (Array.isArray(all) ? all : [])
    .filter((r) => r.draft !== true && typeof r.tag_name === "string")
    .map((r) => (r.tag_name as string).replace(/^v/, ""))
    .filter(isVersion)
    .sort((a, b) => compare(b, a));
  let problem: Error | undefined;
  for (const v of versions.slice(0, TRIES)) {
    try {
      const found = await at(`${source.releases}/download/v${v}`, v);
      if (found) return found;
    } catch (e) {
      if (o.signal?.aborted) throw e;
      problem ??= e as Error;
      // a stable release is newer than its betas: nothing older is worth asking for once one was looked at
      if (channelOf(v) === "stable") break;
    }
  }
  if (problem) throw problem;
  return undefined;
}
