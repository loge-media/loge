// UX5 and UX5.1: adopt an existing stack. Finds the user's own Jellyfin, Sonarr, Radarr, Prowlarr, Bazarr and requests app
// (Seerr, Jellyseerr) containers (by image, any name, Compose or not), reads their API keys from their config files, and
// lets Loge use them instead of creating its own. Loge never pulls, recreates, stops, restarts or removes an adopted
// container; what it does change is listed in the report (`changes`) before anything happens. The report itself only reads.
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  type AdoptDocker,
  env,
  FACTS,
  facts,
  imageRepo,
  inspectFull,
  isLoge,
  kindOf,
  type Mount,
  mapPath,
  routeOf,
  TITLES,
} from "./adopt/inspect.ts";
import { NETWORK, versions } from "./catalog.ts";
import { ADOPTABLE, type Adoptable, type Config, isAdopted, storageLayout } from "./config.ts";
import type { Ctx, StepResult } from "./ctx.ts";
import type { Docker } from "./docker.ts";
import { http } from "./http.ts";
import type { Store } from "./secrets.ts";

export {
  type AdoptDocker,
  adoptedHealth,
  type Facts,
  type Inspect,
  imageRepo,
  jellyfinDbKeys,
  type Kind,
  kindOf,
  type Mount,
  mapPath,
  parseArrConfig,
  parseBazarrConfig,
  type Route,
  routeOf,
  TITLES,
} from "./adopt/inspect.ts";
export * from "./adopt/report.ts";
// ------------------------------------------------------------------ adoption during a run

/** How Loge reaches an adopted service, kept in state.json for jobs and the panel between runs. */
export interface Endpoint {
  service: Adoptable;
  /** Docker id */
  container: string;
  name: string;
  image: string;
  /** as Loge's containers (and the controller on the loge network) reach it */
  host: string;
  port: number;
  urlBase: string;
  /** from the host, for `loge apply` outside a container */
  hostUrl: string;
  /** on the loge network: it reaches Loge's containers by name too (Gelato → AIOStreams) */
  onNetwork: boolean;
  mounts: Mount[];
  /** user for files Loge writes into it (lsio PUID:PGID, else the image's user) */
  user?: string;
  /** host port it is published on for the LAN (not loopback-only), for the panel's "Open" */
  lanPort?: number;
}

const STATE_KEY = "adopt.resolved";

export const endpoints = (store: Pick<Store, "get">): Partial<Record<Adoptable, Endpoint>> =>
  store.get<Partial<Record<Adoptable, Endpoint>>>(STATE_KEY) ?? {};

/**
 * A service that was adopted in an earlier run and no longer is: Loge lets go of it before it creates its own. The
 * user's API key is forgotten (Loge's own service would otherwise be created with it, and Seerr or Bazarr could not tell
 * the two apart by their key), and the user's container leaves the loge network if it answers there to the service's
 * name, which Loge's own container needs (`docker network connect` was Loge's doing; this is its documented undo).
 * Nothing else on the user's container changes.
 */
export async function releaseAdopted(
  docker: Pick<Docker, "call" | "inspect">,
  store: Store,
  config: Pick<Config, "adopt">,
): Promise<StepResult[]> {
  const known = endpoints(store);
  const gone = (Object.keys(known) as Adoptable[]).filter((id) => !isAdopted(config, id));
  if (!gone.length) return [];
  const out: StepResult[] = [];
  for (const id of gone) {
    const e = known[id];
    const did: string[] = [];
    try {
      rmSync(join(store.secretsDir, `${id}.apikey`));
      did.push("its API key forgotten");
    } catch {}
    try {
      const info = e ? ((await docker.inspect(e.container)) as NetInspect | undefined) : undefined;
      if (info?.NetworkSettings?.Networks?.[NETWORK]?.Aliases?.includes(id)) {
        await docker.call("POST", `/networks/${NETWORK}/disconnect`, { Container: e?.container });
        did.push(`taken off the loge network, where it answered to "${id}"`);
      }
    } catch (err) {
      did.push(
        `still on the loge network as "${id}" (${(err as Error).message}); run: docker network disconnect loge ${e?.name}`,
      );
    }
    delete known[id];
    out.push({
      service: id,
      step: "adopt",
      status: "done",
      detail: `${e?.name ?? id} is no longer adopted${did.length ? `: ${did.join("; ")}` : ""}`,
    });
  }
  store.set(STATE_KEY, Object.keys(known).length ? known : undefined);
  return out;
}

interface NetInspect {
  NetworkSettings?: { Networks?: Record<string, { Aliases?: string[] | null } | undefined> };
}

/** Host, port and URL base under which Loge's containers reach a service: an adopted one, or Loge's own by name. */
export function peer(
  ctx: Pick<Ctx, "config" | "store">,
  id: string,
  port: number,
): { host: string; port: number; urlBase: string } {
  const e = isAdopted(ctx.config, id) ? endpoints(ctx.store)[id as Adoptable] : undefined;
  return e ? { host: e.host, port: e.port, urlBase: e.urlBase } : { host: id, port, urlBase: "" };
}

/**
 * Host, port and URL base under which the adopted container `from` (the user's Seerr or Bazarr) reaches service `id`.
 * On the loge network that is the same as for Loge's own containers. Off it, only an adopted service that Loge itself
 * reaches through its published port works (the host's address is the same from every container); a name on the loge
 * network does not resolve there, and the sentence says what to do.
 */
export function peerFrom(
  ctx: Pick<Ctx, "config" | "store">,
  from: Adoptable,
  id: string,
  port: number,
): { host: string; port: number; urlBase: string } {
  const all = endpoints(ctx.store);
  const me = all[from];
  const p = peer(ctx, id, port);
  if (!me || me.onNetwork) return p;
  const target = isAdopted(ctx.config, id) ? all[id as Adoptable] : undefined;
  if (target && !target.onNetwork) return p;
  throw new Error(
    `your ${TITLES[from]} (${me.name}) is not on the loge network, so it cannot reach ${target ? `${target.name} there` : `Loge's ${id}`}: allow Loge to connect it (Existing stack), or add ${id} to it yourself`,
  );
}

/** Base URL of an adopted service for the controller. */
export const endpointUrl = (e: Endpoint, inContainer: boolean) =>
  `${inContainer ? `http://${e.host}:${e.port}` : e.hostUrl}${e.urlBase}`;

/** A Loge path as the adopted Jellyfin sees it (unchanged for Loge's own Jellyfin). */
export function jellyfinPath(ctx: Pick<Ctx, "config" | "store">, p: string): string | undefined {
  if (!isAdopted(ctx.config, "jellyfin")) return p;
  const e = endpoints(ctx.store).jellyfin;
  return e ? mapPath(storageLayout(ctx.config).mounts, e.mounts, p) : undefined;
}

/** Jellyfin's auth header (the same one src/wire/jellyfin.ts sends; newer releases drop the legacy ones). */
const jfAuth = (key: string) => ({
  Authorization: `MediaBrowser Client="Loge", Device="controller", DeviceId="loge-controller", Version="${versions.loge}", Token="${key}"`,
});

/** true: the key works; false: refused; a string: the service did not answer at all (why). */
async function keyWorks(base: string, id: Adoptable, key: string): Promise<boolean | string> {
  const f = FACTS[id];
  const headers: Record<string, string> = id === "jellyfin" ? jfAuth(key) : { [f.header]: key };
  try {
    return (await http(base + f.probe, { headers, timeoutMs: 10_000 })).status === 200;
  } catch (e) {
    const c = (e as { cause?: { code?: string } }).cause?.code;
    return c ?? (e as Error).message;
  }
}

/** Loge's own Jellyfin API key ("loge"), made with a key read from the database; the user can revoke it there. */
async function ownJellyfinKey(base: string, key: string): Promise<string> {
  const headers = jfAuth(key);
  const list = async () => {
    const r = await http(`${base}/Auth/Keys`, { headers, timeoutMs: 10_000 });
    if (r.status !== 200) return [];
    return (JSON.parse(r.text) as { Items?: { AccessToken: string; AppName: string }[] }).Items ?? [];
  };
  let own = (await list()).find((k) => k.AppName === "loge")?.AccessToken;
  if (!own) {
    await http(`${base}/Auth/Keys?app=loge`, { method: "POST", headers, timeoutMs: 10_000 });
    own = (await list()).find((k) => k.AppName === "loge")?.AccessToken;
  }
  return own ?? key;
}

/**
 * Before reconcile: find each adopted container, attach it to the loge network if allowed, read and check its API key.
 * Writes the endpoints to state.json and the keys to /data/secrets/<id>.apikey (where every wiring step looks).
 */
export async function resolveAdopted(
  ctx: Pick<Ctx, "config" | "store" | "secrets" | "log"> & { docker: AdoptDocker },
  inContainer: boolean,
): Promise<{ results: StepResult[]; endpoints: Endpoint[] }> {
  const results: StepResult[] = [];
  const eps: Endpoint[] = [];
  const adopt = ctx.config.adopt ?? {};
  for (const id of ADOPTABLE) {
    const a = adopt[id];
    if (!a) continue;
    const fail = (detail: string) => results.push({ service: id, step: "adopt", status: "failed", detail });
    try {
      const i = await inspectFull(ctx.docker, a.container);
      if (!i) {
        fail(`there is no container ${a.container} on this host: start it, or remove ${id} from Adopt`);
        continue;
      }
      if (isLoge(i.Config.Labels)) {
        fail(`${a.container} is one of Loge's own containers`);
        continue;
      }
      const kind = kindOf(i.Config.Image);
      if (kind !== id) {
        fail(`${a.container} runs ${i.Config.Image}, which is not ${TITLES[id]}`);
        continue;
      }
      if (!i.State.Running) {
        fail(
          `${a.container} is ${i.State.Status}: start it yourself (Loge never starts a container it did not create)`,
        );
        continue;
      }
      // Jellyfin's database is copied only when the stored key stopped working (below)
      let fx = await facts(ctx.docker, id, i, { keys: id !== "jellyfin" });
      if (fx.blocked) {
        fail(`${a.container}: ${fx.blocked}`);
        continue;
      }
      const route = routeOf(i, fx.port);
      const changed: string[] = [];
      let host: string;
      let port = fx.port;
      if (route.onLoge) host = route.logeNames.includes(id) ? id : route.onLoge;
      else if (a.connect && route.canConnect) {
        // a live attach: the container keeps running; Compose drops it on its next recreate, the next run adds it again
        await ctx.docker.call("POST", `/networks/${NETWORK}/connect`, {
          Container: i.Id,
          EndpointConfig: { Aliases: [id] },
        });
        changed.push("connected to the loge network");
        host = id;
      } else if (route.hostPort) {
        const gw = await gateway(ctx.docker);
        if (!gw) {
          fail("the loge network has no gateway address to reach host ports through");
          continue;
        }
        host = gw;
        port = route.hostPort;
      } else {
        fail(
          route.canConnect
            ? `Loge cannot reach ${a.container}: allow connecting it to the loge network, or publish port ${fx.port}`
            : `Loge cannot reach ${a.container}: publish port ${fx.port} (its network mode cannot be joined)`,
        );
        continue;
      }
      const ip = Object.values(i.NetworkSettings?.Networks ?? {}).find((n) => n.IPAddress)?.IPAddress;
      const hostUrl = route.hostPort
        ? `http://127.0.0.1:${route.hostPort}`
        : ip
          ? `http://${ip}:${fx.port}`
          : `http://127.0.0.1:${fx.port}`;
      const ep: Endpoint = {
        service: id,
        container: i.Id,
        name: a.container,
        image: i.Config.Image,
        host,
        port,
        urlBase: fx.urlBase,
        hostUrl,
        onNetwork: host === id || route.logeNames.includes(host),
        mounts: (i.Mounts ?? []).map((m) => ({
          Type: m.Type,
          ...(m.Name ? { Name: m.Name } : {}),
          Source: m.Source,
          Destination: m.Destination,
        })),
        ...(env(i, "PUID")
          ? { user: `${env(i, "PUID")}:${env(i, "PGID") ?? env(i, "PUID")}` }
          : i.Config.User
            ? { user: i.Config.User }
            : {}),
        ...(route.hostPort ? { lanPort: route.hostPort } : {}),
      };
      const base = endpointUrl(ep, inContainer);
      // *arr: the key from its files first, then a stored one. Jellyfin: the stored one (Loge's own, or pasted in the
      // panel), then those in its database.
      const stored = ctx.secrets.has(`${id}.apikey`) ? ctx.secrets.get(`${id}.apikey`) : undefined;
      let key: string | undefined;
      const tried: string[] = [];
      let unreachable = "";
      const attempt = async (list: (string | undefined)[]) => {
        for (const k of list) {
          if (!k || tried.includes(k) || unreachable) continue;
          tried.push(k);
          const r = await keyWorks(base, id, k);
          if (r === true) return k;
          if (typeof r === "string") unreachable = r;
        }
        return undefined;
      };
      if (id === "jellyfin") {
        key = await attempt([stored]);
        if (!key) {
          fx = await facts(ctx.docker, id, i);
          key = await attempt(fx.keys);
        }
      } else key = await attempt([...fx.keys, stored]);
      const tries = tried;
      if (unreachable) {
        fail(`Loge cannot reach ${TITLES[id]} at ${base} (${unreachable})`);
        continue;
      }
      if (!key) {
        fail(
          tries.length
            ? `${TITLES[id]} at ${base} does not accept the API key (${fx.keyFrom})`
            : `the API key is ${fx.keyFrom}`,
        );
        continue;
      }
      if (id === "jellyfin") key = await ownJellyfinKey(base, key);
      if (key !== stored) {
        ctx.secrets.set(`${id}.apikey`, key);
        changed.push(stored ? "API key changed" : `API key from ${fx.keys.includes(key) ? fx.keyFrom : "Jellyfin"}`);
      }
      eps.push(ep);
      results.push({
        service: id,
        step: "adopt",
        status: changed.length ? "done" : "ok",
        detail: `${a.container} (${imageRepo(i.Config.Image)}) at ${host}:${port}${fx.urlBase}${changed.length ? `; ${changed.join(", ")}` : ""}`,
      });
    } catch (e) {
      fail((e as Error).message);
    }
  }
  ctx.store.set(STATE_KEY, Object.fromEntries(eps.map((e) => [e.service, e])));
  return { results, endpoints: eps };
}

/** The loge network's address on this host: what reaches a container through a published port from this host has it. */
export async function gateway(docker: Pick<AdoptDocker, "call">): Promise<string | undefined> {
  const n = await docker.call<{ IPAM?: { Config?: { Gateway?: string }[] } }>("GET", `/networks/${NETWORK}`);
  return n.IPAM?.Config?.find((x) => x.Gateway && !x.Gateway.includes(":"))?.Gateway;
}
