// One large file from the network to the disk: goes on where it stopped, and is never taken for whole before its size and
// hash are the signed manifest's.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, renameSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { type Package, safeUrl } from "./release.ts";

export async function hashFile(path: string, signal?: AbortSignal): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) h.update(chunk as Buffer);
  return h.digest("hex");
}

export const intact = async (path: string, p: Package, signal?: AbortSignal): Promise<boolean> =>
  existsSync(path) && statSync(path).size === p.size && (await hashFile(path, signal)) === p.sha256;

export class WrongFile extends Error {}

/** A server that sends nothing for this long is gone. */
const STALL_MS = 60_000;

export async function download(
  p: Package,
  path: string,
  o: { signal: AbortSignal; progress?: (done: number) => void; fetcher?: typeof fetch; stallMs?: number },
): Promise<void> {
  const { signal } = o;
  if (await intact(path, p, signal)) return;
  const part = `${path}.part`;
  const have = existsSync(part) ? statSync(part).size : 0;
  const from = have < p.size ? have : 0;
  const stalled = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(new Error("the download stopped")), o.stallMs ?? STALL_MS);
  };
  alive();
  try {
    if (have !== p.size) {
      const r = await (o.fetcher ?? fetch)(safeUrl(p.url), {
        headers: { "User-Agent": "Loge-Desktop", ...(from ? { Range: `bytes=${from}-` } : {}) },
        signal: AbortSignal.any([signal, stalled.signal]),
      });
      if (r.url) safeUrl(r.url);
      const goesOn = r.status === 206 && r.headers.get("content-range")?.startsWith(`bytes ${from}-`);
      if (!r.body || (r.status !== 200 && !goesOn)) {
        await r.body?.cancel();
        // a range the server does not have: the part is not of this file
        if (r.status === 416 || r.status === 206) rmSync(part, { force: true });
        throw new Error(
          r.status === 404 ? "the release's package is not there" : `the server answered ${r.status} for the package`,
        );
      }
      const file = await open(part, goesOn ? "a" : "w", 0o600);
      let done = goesOn ? from : 0;
      try {
        for await (const chunk of r.body) {
          alive();
          done += chunk.length;
          if (done > p.size) throw new WrongFile("the package is larger than its release says");
          await file.appendFile(chunk);
          o.progress?.(done);
        }
        await file.sync();
      } finally {
        await file.close();
      }
      if (done < p.size) throw new Error("the connection was cut; the next try goes on from here");
    }
    clearTimeout(timer);
    if (!(await intact(part, p, signal))) throw new WrongFile("the package is not the one its release was signed for");
  } catch (e) {
    if (e instanceof WrongFile) rmSync(part, { force: true });
    throw e;
  } finally {
    clearTimeout(timer);
  }
  rmSync(path, { force: true });
  renameSync(part, path);
}
