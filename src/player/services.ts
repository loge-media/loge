// What every route of the player shares: the settings and what is derived from them, the upstream clients, the
// limiters. Settings can change at run time (`PUT /internal/config`), so everything reads them per request.
import type { Catalogue } from "./catalogue.ts";
import type { PlayerSettings } from "./contracts.ts";
import type { HandoffStore } from "./handoff.ts";
import type { Fetch } from "./http.ts";
import type { ItemAccess } from "./item-access.ts";
import type { JellyfinClient } from "./jellyfin.ts";
import type { Logger } from "./log.ts";
import type { Cidr, Net, TrustedProxies } from "./net.ts";
import type { LoginLimiter, WindowLimiter } from "./ratelimit.ts";
import type { SeerrClient } from "./seerr.ts";
import type { Session, SessionSealers, TokenChecker } from "./session.ts";
import type { SettingsStore } from "./settings.ts";

export interface Services {
  /** Loge Desktop: the only `Host` values it answers for, from its start on (the settings' list otherwise) */
  hosts?: string[];
  /** Loge Desktop: ends the session cookie's name (src/player/session.ts) */
  cookieTag?: string;
  settings: SettingsStore;
  logger: Logger;
  now: () => number;
  fetch: Fetch;
  jellyfin: JellyfinClient;
  /** null without requests (no Seerr in the settings) */
  seerr: () => SeerrClient | null;
  /** popular titles from outside the library, for the suggestions */
  catalogue: Catalogue;
  /** null before the first settings */
  sealer: () => SessionSealers | null;
  proxies: TrustedProxies;
  /** the networks this process is in itself (household.ts) */
  ownNetworks: () => Cidr[];
  /** this process' secret with the controller: also what the panel asks for (panel.ts) */
  token: string;
  tokens: TokenChecker;
  /** since the start: whether somebody came with an address of the home network, and with one of Docker's (household.ts) */
  visitors: { seen: boolean; hidden: boolean };
  /** which titles a user may play */
  access: ItemAccess;
  logins: LoginLimiter;
  clientLog: WindowLimiter;
  handoffLimit: WindowLimiter;
  handoffs: HandoffStore;
  /** wait after a wrong password, so guessing is slow even below the limits */
  failureDelayMs: number;
}

export interface AppEnv {
  Variables: {
    net: Net;
    ownNetworks: () => Cidr[];
    /** set for every `/api` route but the few that work without settings */
    settings: PlayerSettings;
    session: Session;
  };
}
