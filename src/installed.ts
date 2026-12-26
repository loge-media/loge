// Which release an install belongs to. `loge apply` started from another image must not bring the services to its own
// versions: that would be an update without the copies the "Updates" tab makes, so without a way back.
import { type Service, versions, volumesOf } from "./catalog.ts";
import type { Docker } from "./docker.ts";
import { oneShot } from "./healthcheck.ts";
import { HELPER_LABEL } from "./helpers.ts";
import { http } from "./http.ts";
import { type Inspect, self } from "./releases.ts";
import type { Store } from "./secrets.ts";
import { copiedVolumes, installedRelease } from "./update.ts";
import { withData } from "./update-copy.ts";

/** state.json: the release of the last controller (or, without one, of the first `loge apply`). */
const KEY = "loge.release";
export function recordRelease(store: Pick<Store, "get" | "set">): void {
  if (store.get(KEY) !== versions.loge) store.set(KEY, versions.loge);
}

/** The release that ran here last, as far as anything tells. */
export const recordedRelease = (store: Pick<Store, "get">, dataDir: string): string | undefined =>
  store.get<string>(KEY) ?? installedRelease(dataDir);

type Mount = Inspect["Mounts"][number];
type Listed = { Id: string; State: string; Labels?: Record<string, string>; Mounts?: Mount[] };
type Controller = Inspect & { NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> } };
const sourceOf = (m: Mount) => (m.Type === "volume" ? m.Name : m.Source);

/** The containers that run Loge's panel on the same data; the running ones, or all when none runs. */
async function controllers(docker: Docker, dataSource: string, myId: string): Promise<Controller[]> {
  const same = (await docker.call<Listed[]>("GET", "/containers/json?all=1")).filter(
    (c) => c.Id !== myId && !c.Labels?.[HELPER_LABEL] && c.Mounts?.some((m) => sourceOf(m) === dataSource),
  );
  const found: Controller[] = [];
  for (const c of same) {
    const x = (await docker.inspect(c.Id)) as Controller | undefined;
    const line = [...(x?.Config.Entrypoint ?? []), ...(x?.Config.Cmd ?? [])];
    if (x && line.some((a) => a.endsWith("/main.ts")) && !oneShot(line.join("\0"))) found.push(x);
  }
  const running = found.filter((x) => x.State.Running);
  return running.length ? running : found;
}

async function askVersion(c: Controller): Promise<string | undefined> {
  const port = (c.Config.Env ?? []).find((e) => e.startsWith("LOGE_PORT="))?.slice(10) || "8080";
  for (const n of Object.values(c.NetworkSettings?.Networks ?? {})) {
    if (!n.IPAddress) continue;
    try {
      const r = await http(`http://${n.IPAddress}:${port}/api/state`, { timeoutMs: 3000 });
      const v = (JSON.parse(r.text) as { version?: unknown }).version;
      if (r.status === 200 && typeof v === "string") return v;
    } catch {}
  }
  return undefined;
}

type Hook = (svc: Service, id?: string) => Promise<void>;

/**
 * Before `loge apply` from the command line, under the run lock. Throws when the install belongs to another release. When
 * nothing tells (made by a release that did not record it, and no controller), services keep running and may be changed,
 * but the returned hook refuses a new image. A first install passes: there is nothing to lose.
 */
export async function checkRelease(
  docker: Docker,
  dataDir: string,
  store: Pick<Store, "get" | "set">,
  whoami: typeof self = self,
): Promise<Hook | undefined> {
  const me = await whoami(docker, dataDir);
  const found = me?.dataSource ? await controllers(docker, me.dataSource, me.raw.Id) : [];
  for (const c of found) {
    if (c.Image === me?.imageId) continue;
    const v = c.State.Running ? await askVersion(c) : undefined;
    if (v === versions.loge) continue;
    const name = c.Name.replace(/^\//, "");
    throw new Error(
      `this is Loge ${versions.loge}, but the container ${name} ${v ? `runs Loge ${v}` : "is made from another image"}; nothing was changed. ` +
        `Apply with its own image: docker run --rm --volumes-from ${name} "$(docker inspect -f '{{.Image}}' ${name})" apply. ` +
        'To change the release go through "Updates" in the panel.',
    );
  }
  if (found.length) return undefined;

  const services = (await docker.listContainers("loge.managed=true")).some((c) => c.Labels["loge.service"]);
  const volumes = (await docker.listVolumes("loge.managed=true")).some((v) => copiedVolumes([v.Name]).length);
  if (!services && !volumes) {
    recordRelease(store);
    return undefined;
  }
  const known = recordedRelease(store, dataDir);
  if (known === versions.loge) return undefined;
  if (known)
    throw new Error(
      `this is Loge ${versions.loge}, but the services belong to Loge ${known}; nothing was changed. ` +
        `Apply with the image tag ${known}. To change the release start the panel of ${known} and go through "Updates".`,
    );
  return async (svc, id) => {
    if (!id && !(await withData(docker, copiedVolumes(volumesOf(svc)))).length) return;
    throw new Error(
      `it would get another image, and nothing tells which release this install belongs to. Apply with the image Loge was installed with, or start its panel and use "Updates"`,
    );
  };
}
