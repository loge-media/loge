// The ways to the player that Loge has set up, for the apps (docs/player.md §2.4.3): this host's address at home, the
// name Tailscale Serve publishes and the own domain. What the last Apply found is in state.json; the player gets it with
// its settings (src/wire/player.ts) and tells an app that is signed in. Never what loge.yaml merely asks for.
import { lanAddress } from "./access.ts";
import { publicHost } from "./config.ts";
import { type Ctx, done, type Outcome, ok, type StepResult } from "./ctx.ts";
import { discovery, hostProblem } from "./discovery.ts";
import { HOME_IPV4 } from "./player/app-link.ts";
import { type Address, MAX_ADDRESSES, PLAYER_PORT } from "./player/contracts.ts";
import { tailnetUrls } from "./plugins/tailnet.ts";
import type { Store } from "./secrets.ts";
import { OWNED_KEY, type Owned } from "./tailscale.ts";
import { ADDRESSES, internalUrl, sync } from "./wire/player.ts";

const PLAYER_HOST = [{ service: "player", key: "player" as const, target: "" }];
/** A tailnet name and a domain have to fit, too. */
const MAX_HOME = MAX_ADDRESSES - 2;

type Look = Pick<Ctx, "docker" | "config">;

/**
 * This host in its home network. The container of the search (src/announce/) sees every network card; without it the
 * card of the default route counts. A public address (a rented server) is not one to use without HTTPS, and a container
 * in a virtual machine (Docker Desktop) sees only that machine's. Undefined: nobody could tell right now.
 */
async function atHome(ctx: Look, lan: typeof lanAddress): Promise<Address[] | undefined> {
  if (hostProblem()) return [];
  const search = await discovery(ctx.docker, ctx.config);
  const ips = search.state === "on" ? search.addresses : [await lan(ctx.docker)];
  const list = ips.flatMap((ip) => (ip && HOME_IPV4.test(ip) ? [`http://${ip}:${PLAYER_PORT}`] : []));
  return list.length
    ? list
        .sort()
        .slice(0, MAX_HOME)
        .map((url) => ({ kind: "home", url }))
    : undefined;
}

export const known = (store: Pick<Store, "get">): Address[] => store.get<Address[]>(ADDRESSES) ?? [];
const isHome = (a: Address) => a.kind === "home";

/** The addresses in the order an app tries them: at home without a detour, then the ones that also work elsewhere. */
export async function findAddresses(ctx: Look & Pick<Ctx, "store">, lan = lanAddress): Promise<Address[]> {
  const { access } = ctx.config;
  const host = publicHost(ctx.config, "player");
  const tailnet = tailnetUrls(ctx.config, PLAYER_HOST, ctx.store.get<Owned>(OWNED_KEY)).player;
  return [
    ...((await atHome(ctx, lan)) ?? known(ctx.store).filter(isHome)),
    ...(tailnet ? [{ kind: "tailnet" as const, url: tailnet }] : []),
    ...(access.mode === "domain" && host ? [{ kind: "domain" as const, url: `https://${host}` }] : []),
  ];
}

const said = (list: Address[]) => list.map((a) => a.url).join(", ") || "none that Loge knows";

/** Keeps the list and hands it to the player. The old one stays when the player does not take the new one. */
async function save(ctx: Ctx, list: Address[]): Promise<Outcome> {
  const before = known(ctx.store);
  if (JSON.stringify(before) === JSON.stringify(list)) return ok(said(list));
  ctx.store.set(ADDRESSES, list);
  try {
    await sync(ctx, internalUrl(ctx));
  } catch (e) {
    ctx.store.set(ADDRESSES, before);
    throw e;
  }
  return done(said(list));
}

/** The last line of a run. */
export async function addressesResult(ctx: Ctx, lan = lanAddress): Promise<StepResult> {
  const step = { service: "player", step: "addresses for the apps" };
  try {
    return { ...step, ...(await save(ctx, await findAddresses(ctx, lan))) };
  } catch (e) {
    return { ...step, status: "failed", detail: (e as Error).message };
  }
}

/** Between two runs: the router may have given this host another address. The other ways only change with an Apply. */
export async function refreshHome(ctx: Ctx, lan = lanAddress): Promise<Outcome> {
  const now = await atHome(ctx, lan);
  const list = known(ctx.store);
  return now ? save(ctx, [...now, ...list.filter((a) => !isHome(a))]) : ok(said(list));
}
