// The player's wiring step "connect" (docs/player.md §2.5): the controller sends the player everything it needs on its
// internal listener (8091, never published on a server, never routed by Caddy). Keys are learnt during wiring, so they
// travel here and not in the container's environment, where they would change the spec hash. A second run with the
// same settings only compares the hash and changes nothing.
import { PANEL } from "../access.ts";
import { peer } from "../adopt.ts";
import { versions } from "../catalog.ts";
import { type Config, publicHost } from "../config.ts";
import { type Ctx, done, type Outcome, ok } from "../ctx.ts";
import { fronted } from "../front.ts";
import { http } from "../http.ts";
import {
  FEATURES,
  type Feature,
  InternalHealthSchema,
  type PlayerSettings,
  PlayerSettingsSchema,
} from "../player/contracts.ts";
import { settingsHash } from "../player/settings-hash.ts";
import { activePlugins } from "../plugins/index.ts";
import { hex, type Store } from "../secrets.ts";
import { manifestUrl } from "./aiostreams.ts";
import { accountsOf, homeHolds } from "./household.ts";

/** Secret: the bearer token of the player's internal listener (also in its environment). */
export const TOKEN = "player.token";
/** Secret: the key the player seals its session cookies with; kept in /data, so sessions survive export and import. */
export const SESSION = "player.session";
const INTERNAL_PORT = 8091;
/**
 * state.json: whether the last Apply left Loge in the home network only. The settings also go out between two Applies
 * (a new PIN, a new Loge password), when loge.yaml may already say so and the way in from outside is still open.
 */
const HOME_ONLY = "player.homeOnly";
/** state.json: goes up with every new Loge password (src/panel/auth.ts), so the player ends sessions made with an old one. */
export const PASSWORD_EPOCH = "panel.passwordEpoch";
/** state.json: the count the player confirmed last. */
const TOLD_EPOCH = "player.passwordEpoch";

/** What films to take along may use of the disk when loge.yaml says nothing (`player.downloadsGb`). */
const DOWNLOADS_GB = 20;
/** state.json: the ways to the player that the last Apply set up (src/addresses.ts). */
export const ADDRESSES = "player.addresses";

/** The Loge password was changed, and the player still lets in who signed in with an old one. */
export const playerBehind = (store: Pick<Store, "get">): boolean =>
  (store.get<number>(PASSWORD_EPOCH) ?? 0) !== (store.get<number>(TOLD_EPOCH) ?? 0);

/** What the active plugins add to the player, in FEATURES order. */
export function playerFeatures(c: Config): Feature[] {
  const on = new Set(activePlugins(c).flatMap((p) => p.app?.(c).features ?? []));
  return FEATURES.filter((f) => on.has(f));
}

/** Where the player reaches a service: on the loge network by name, an adopted one where Loge's containers reach it. */
const fromPlayer = (ctx: Pick<Ctx, "config" | "store">, id: string, port: number) => {
  const p = peer(ctx, id, port);
  return `http://${p.host}:${p.port}${p.urlBase}`;
};

/** The settings for this config; the secrets are made on first use. */
export function settingsFor(
  ctx: Pick<Ctx, "config" | "store" | "secrets"> & Partial<Pick<Ctx, "native" | "url">>,
): PlayerSettings {
  const c = ctx.config;
  const features = playerFeatures(c);
  const panelHost = publicHost(c, "panel");
  const seerrKey = ctx.secrets.has("seerr.apikey") ? ctx.secrets.get("seerr.apikey") : undefined;
  const seerr =
    features.includes("requests") && seerrKey ? { url: fromPlayer(ctx, "seerr", 5055), apiKey: seerrKey } : null;
  const prefer = c.presets.language.prefer.filter((l) => l === "original" || /^[a-z]{2}$/.test(l));
  return PlayerSettingsSchema.parse({
    version: 1,
    release: versions.loge,
    session: { secret: ctx.secrets.get(SESSION, () => hex(32)) },
    // Loge Desktop: next to it on this computer
    jellyfin: { url: ctx.native && ctx.url ? ctx.url("jellyfin") : fromPlayer(ctx, "jellyfin", 8096) },
    // without the requests feature the player gets no Seerr key at all
    seerr,
    // the lists Jellyfin's streaming plugin searches in, for the suggestions
    catalog: (features.includes("streaming") && manifestUrl(ctx)) || null,
    // Caddy is the one peer whose forwarded headers count; with the user's own proxy in front only the ones the user
    // names in loge.yaml (nobody by default), and only there their cookie setting
    trustedProxies: fronted(c) ? ["caddy"] : (c.player?.trustedProxies ?? []),
    allowedHosts: [],
    cookies: { secure: fronted(c) ? "auto" : (c.player?.cookies ?? "auto") },
    hsts: fronted(c),
    features: seerr ? features : features.filter((f) => f !== "requests"),
    nav: [],
    language: {
      audio: prefer.length ? prefer : ["original", "en"],
      ui: c.locale.language.toLowerCase().startsWith("de") ? "de" : "en",
      country: /^[A-Z]{2}$/.test(c.locale.country) ? c.locale.country : "US",
    },
    requests: { newRequesters: c.player?.newRequesters ?? "import" },
    // tiles only where the player can tell who is at home, like the accounts behind them
    profiles: (c.profiles ?? []).flatMap((p) => {
      const a = accountsOf(ctx.store)[p.id];
      if (!a || a.lock === "unset" || a.half || a.off || a.restored) return [];
      return [
        {
          userId: a.userId.replaceAll("-", "").toLowerCase(),
          name: p.name,
          lock: a.lock,
          requests: p.newTitles !== "none",
          keep: p.newTitles === "auto",
        },
      ];
    }),
    awayAddresses: homeHolds(ctx) ? c.access.remote : ["0.0.0.0/0"],
    // only Loge's own way into the tailnet says who is asking; without it the setting means "at home"
    openProfiles:
      c.player?.openProfiles === "tailnet" && c.access.mode !== "tailscale"
        ? "home"
        : (c.player?.openProfiles ?? "home"),
    hiddenIsHome: c.access.mode === "lan" && ctx.store.get<boolean>(HOME_ONLY) !== false,
    // Loge Desktop signs its window in by itself; nobody knows its password
    loge: ctx.native ? null : { url: `http://${PANEL}`, epoch: ctx.store.get<number>(PASSWORD_EPOCH) ?? 0 },
    // on the desktop the film is on this computer already
    downloads: { maxBytes: ctx.native ? 0 : (c.player?.downloadsGb ?? DOWNLOADS_GB) * 1_000_000_000 },
    panelUrl: c.access.mode === "domain" && panelHost ? `https://${panelHost}` : null,
    // Loge Desktop answers on its own computer only
    addresses: ctx.native ? [] : (ctx.store.get(ADDRESSES) ?? []),
  });
}

/** The player's internal listener, as the controller reaches it (by name in a container, else the host's loopback). */
export function internalUrl(ctx: Pick<Ctx, "url"> & Partial<Pick<Ctx, "native">>): string {
  const u = new URL(ctx.url("player"));
  // after the line above, which on the desktop only lets a player through that runs
  if (ctx.native) return ctx.native.playerInternal;
  u.port = String(INTERNAL_PORT);
  return u.origin;
}

export const playerAuth = (ctx: Pick<Ctx, "secrets">) => ({ Authorization: `Bearer ${ctx.secrets.get(TOKEN)}` });

export async function connect(ctx: Ctx): Promise<Outcome> {
  const homeOnly = ctx.config.access.mode === "lan";
  if (ctx.store.get(HOME_ONLY) !== homeOnly) ctx.store.set(HOME_ONLY, homeOnly);
  return sync(ctx, internalUrl(ctx));
}

/** Send the settings to the player's internal listener at `base`, unless it has them already. */
export async function sync(
  ctx: Pick<Ctx, "config" | "store" | "secrets"> & Partial<Pick<Ctx, "native" | "url">>,
  base: string,
): Promise<Outcome> {
  const want = settingsFor(ctx);
  const cur = await http(`${base}/internal/config`, { headers: playerAuth(ctx), timeoutMs: 10_000 });
  if (cur.status !== 200) throw new Error(`player: GET /internal/config → ${cur.status}`);
  const has = (JSON.parse(cur.text) as { hash?: string | null }).hash ?? null;
  const hash = settingsHash(want);
  const told = () => {
    if (want.loge && want.loge.epoch !== (ctx.store.get<number>(TOLD_EPOCH) ?? 0))
      ctx.store.set(TOLD_EPOCH, want.loge.epoch);
  };
  if (has === hash) {
    told();
    return ok(describe(want));
  }
  const put = await http(`${base}/internal/config`, {
    method: "PUT",
    body: want,
    headers: playerAuth(ctx),
    timeoutMs: 10_000,
  });
  if (put.status !== 200 && put.status !== 204) throw new Error(`player: PUT /internal/config → ${put.status}`);
  told();
  return done(`${has ? "settings updated" : "connected"}: ${describe(want)}`);
}

/** What the player saw of its visitors since it started; false while it does not answer. */
export async function addressesHidden(
  ctx: Pick<Ctx, "url" | "secrets"> & Partial<Pick<Ctx, "native">>,
): Promise<boolean> {
  if (ctx.native) return false;
  try {
    const r = await http(`${internalUrl(ctx)}/internal/health`, { headers: playerAuth(ctx), timeoutMs: 3_000 });
    return r.status === 200 && InternalHealthSchema.parse(JSON.parse(r.text)).hidden;
  } catch {
    return false;
  }
}

const describe = (s: PlayerSettings) => `${s.features.join(", ") || "no pages"}; audio ${s.language.audio.join(" > ")}`;
