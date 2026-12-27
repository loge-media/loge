// The networks a user connected to one of Loge's containers (`docker network connect`): they are kept when the container
// is made anew, and one that Docker refuses never keeps the container down.
import { NETWORK } from "./catalog.ts";
import type { Ctx } from "./ctx.ts";
import type { ContainerSummary, Docker } from "./docker.ts";
import { busyPort, startWhenFree } from "./ports.ts";
import { endpointsOf, type Inspect } from "./releases.ts";

export type Endpoint = ReturnType<typeof endpointsOf>[number];

export const connect = (docker: Pick<Docker, "call">, id: string, e: Endpoint) =>
  docker
    .call("POST", `/networks/${encodeURIComponent(e.network)}/connect`, { Container: id, EndpointConfig: e.config })
    .catch((x: Error) => {
      throw new Error(`network ${e.network}: ${x.message}`);
    });

const disconnect = (docker: Docker, id: string, network: string) =>
  docker.call("POST", `/networks/${encodeURIComponent(network)}/disconnect`, { Container: id, Force: true });

/** The fixed address of `e` that another container has now, if any. */
async function takenAddress(docker: Docker, e: Endpoint): Promise<string | undefined> {
  const fixed = [e.config.IPAMConfig?.IPv4Address, e.config.IPAMConfig?.IPv6Address].filter(Boolean);
  if (!fixed.length) return undefined;
  type Holder = { IPv4Address?: string; IPv6Address?: string };
  const net = await docker
    .call<{ Containers?: Record<string, Holder> | null }>("GET", `/networks/${encodeURIComponent(e.network)}`)
    .catch(() => undefined); // gone: connecting says so
  const used = Object.values(net?.Containers ?? {}).flatMap((c) => [c.IPv4Address, c.IPv6Address]);
  return fixed.map(String).find((a) => used.some((u) => u?.split("/")[0] === a));
}

/**
 * Connect a container that may be running. Looks first whether its address is free: Docker 24 refuses a taken one, but
 * keeps it in the settings of a running container, whose next start then fails.
 */
async function reconnect(docker: Docker, id: string, e: Endpoint): Promise<void> {
  const taken = await takenAddress(docker, e);
  if (taken) throw new Error(`network ${e.network}: another container has the address ${taken} now`);
  await connect(docker, id, e);
}

/** Loge's own network, as `create()` puts a service on it: the others find it there by its id. */
const ownNetwork = (id: string): Endpoint => ({ network: NETWORK, config: { Aliases: [id] } });

/**
 * Connect a container to those of these networks that it is not on. Docker 29 before 29.10 takes a container off the network
 * it was just connecting when a host port is taken (moby/moby#52480). Its next start then works, but without network and
 * without any published port, and Docker says that all is well.
 */
async function putBack(docker: Pick<Docker, "call">, id: string, endpoints: Endpoint[]): Promise<void> {
  const now = await docker.call<Inspect>("GET", `/containers/${id}/json`);
  const on = now.NetworkSettings?.Networks ?? {};
  for (const e of endpoints) if (!(e.network in on)) await connect(docker, id, e);
}

/** The same for Loge's own network and the container of this service, before a start after one that Docker refused. */
export const putOnOwnNetwork = (docker: Pick<Docker, "call">, id: string, container: string) =>
  putBack(docker, container, [ownNetwork(id)]);

/**
 * Whether a container is off Loge's network, where every service has to be. It is made anew then: what else a start that
 * Docker refused has taken from it is not known.
 */
export const offOwnNetwork = (c: ContainerSummary): boolean => {
  const on = c.NetworkSettings?.Networks;
  return !!on && !(NETWORK in on);
};

/**
 * Start a container that is on these networks. Docker refuses that when one of them was removed while the container was
 * stopped, or when another container took its fixed address there. It then runs without that network: better than not at
 * all. Returns what it lost. A taken host port has nothing to do with the networks: that one is waited for or thrown, and
 * the container stays on all it should be on (`stays`: also those that are not to be taken off when a start fails).
 */
export async function startAgain(
  docker: Docker,
  id: string,
  endpoints: Endpoint[],
  log: (m: string) => void = console.log,
  stays: Endpoint[] = endpoints,
): Promise<string[]> {
  const off: Endpoint[] = [];
  let refused = false;
  const back = () =>
    putBack(
      docker,
      id,
      stays.filter((e) => !off.includes(e)),
    );
  const start = async () => {
    try {
      await docker.start(id);
    } catch (e) {
      if (busyPort((e as Error).message)) {
        refused = true;
        await back().catch(() => {}); // tried again below, once it runs
      }
      throw e;
    }
  };
  const last = (e: Endpoint) => Number(e.network === NETWORK); // the services are there
  const all = [...endpoints].sort((a, b) => last(a) - last(b));
  for (;;) {
    let failed: unknown;
    try {
      await startWhenFree({ start }, id, log);
    } catch (e) {
      if (busyPort((e as Error).message)) all.length = 0;
      failed = e;
    }
    const next = failed ? all.shift() : undefined;
    if (next) {
      await disconnect(docker, id, next.network).then(
        () => off.push(next),
        (e: Error) => console.error(`network ${next.network}: ${e.message}`),
      );
      continue;
    }
    // back on those that were not the reason, also when it does not start for another one
    const lost: string[] = [];
    for (const e of off) await reconnect(docker, id, e).catch((x: Error) => lost.push(x.message));
    if (failed) throw failed;
    if (refused) await back();
    return lost;
  }
}

/** state.json: the user's networks of a service whose container is being made anew, until the new one runs. */
const networksKey = (id: string) => `networks.${id}`;
const pending = (ctx: Pick<Ctx, "store">, id: string) => ctx.store.get<Endpoint[]>(networksKey(id)) ?? [];
/** "host" and "none" are listed like networks, but nothing can be connected next to them. */
const names = (c: ContainerSummary) =>
  Object.keys(c.NetworkSettings?.Networks ?? {}).filter((n) => n !== "host" && n !== "none");

/**
 * Note the networks of a container that are not Loge's own before it is removed or started. An Apply that breaks off
 * before the next container runs leaves the note for the one after it. Docker's list has the names already, so a
 * container on Loge's network alone costs no further call.
 */
export async function keepNetworks(ctx: Ctx, id: string, cur: ContainerSummary): Promise<void> {
  if (!names(cur).some((n) => n !== NETWORK)) return;
  const old = await ctx.docker.call<Inspect>("GET", `/containers/${cur.Id}/json`);
  const own = endpointsOf(old).filter((e) => e.network !== NETWORK);
  // what an earlier run noted and this container never got
  const before = pending(ctx, id);
  const all = [...own, ...before.filter((b) => !own.some((e) => e.network === b.network))];
  if (all.length && JSON.stringify(all) !== JSON.stringify(before)) ctx.store.set(networksKey(id), all);
}

/** Start a service's container on the networks noted for it. `cur`: it was there before this run. Returns what it lost. */
export async function startOnNetworks(ctx: Ctx, id: string, container: string, cur?: ContainerSummary) {
  const lost: string[] = [];
  const has = cur ? names(cur) : [];
  const wanted = pending(ctx, id);
  const on: Endpoint[] = [];
  for (const e of wanted) {
    try {
      if (!has.includes(e.network)) await reconnect(ctx.docker, container, e);
      on.push(e);
    } catch (x) {
      lost.push((x as Error).message);
    }
  }
  const log = (m: string) => ctx.log(`${id}: ${m}`);
  lost.push(...(await startAgain(ctx.docker, container, on, log, [ownNetwork(id), ...on])));
  if (wanted.length) ctx.store.set(networksKey(id), undefined);
  return lost;
}

/** Whether an earlier run left networks for this service that its container may not have yet. */
export const hasNoted = (ctx: Pick<Ctx, "store">, id: string) => pending(ctx, id).length > 0;
