// What every route of the player shares: the settings and what is derived from them, the upstream clients, the
// limiters. Settings can change at run time (`PUT /internal/config`), so everything reads them per request.
import type { AppDevices } from "./app-devices.ts";
import type { Catalogue } from "./catalogue.ts";
import type { ClipsToForget } from "./clips.ts";
import type { PlayerSettings } from "./contracts.ts";
import type { Downloads } from "./downloads.ts";
import type { GoneAccounts } from "./gone-accounts.ts";
import type { HandoffStore } from "./handoff.ts";
import type { WatchHistory } from "./history.ts";
import type { Fetch } from "./http.ts";
import type { ItemAccess } from "./item-access.ts";
import type { JellyfinClient } from "./jellyfin.ts";
import type { LastPlayed } from "./last-played.ts";
import type { Logger } from "./log.ts";
import type { Cidr, Net, TrustedProxies } from "./net.ts";
import type { Openers } from "./openers.ts";
import type { Playing } from "./playing.ts";
import type { LoginLimiter, WindowLimiter } from "./ratelimit.ts";
import type { Runs } from "./runs.ts";
import type { SearchHistoryStore } from "./search-history.ts";
import type { SeerrClient } from "./seerr.ts";
import type { Session, SessionSealers, TokenChecker } from "./session.ts";
import type { SettingsStore } from "./settings.ts";
import type { Tickets } from "./tickets.ts";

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
  /** which version a resume point belongs to */
  lastPlayed: LastPlayed;
  /** whose playback it is */
  openers: Openers;
  /** which encoder at Jellyfin belongs to a playback */
  runs: Runs;
  /** who watched what, and when */
  history: WatchHistory;
  /** what each user searched for */
  searches: SearchHistoryStore;
  /** clears what is kept for accounts Jellyfin does not have any more */
  goneAccounts: GoneAccounts;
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
  /** Loge's apps that are signed in (docs/player.md §2.4.1) */
  apps: AppDevices;
  /** the addresses their films play from */
  tickets: Tickets;
  /** which titles a user may play */
  access: ItemAccess;
  /** the films that are playing, which downloads make way for */
  playing: Playing;
  /** streams that Jellyfin remembers as a clip */
  clips: ClipsToForget;
  /** films to take along (docs/player.md §2.4.6) */
  downloads: Downloads;
  logins: LoginLimiter;
  clientLog: WindowLimiter;
  handoffLimit: WindowLimiter;
  proofLimit: WindowLimiter;
  handoffs: HandoffStore;
  /** wait after a wrong password, so guessing is slow even below the limits */
  failureDelayMs: number;
  /** how long a request below `/jf/` waits without a sign that anything happens */
  mediaPatienceMs: number;
}

export interface AppEnv {
  Variables: {
    net: Net;
    ownNetworks: () => Cidr[];
    /** set for every `/api` route but the few that work without settings */
    settings: PlayerSettings;
    session: Session;
    /** the app that asks, by its own token; unset for a browser */
    app?: { id: string; ended: AbortSignal };
    /** the device whose ticket is in the address (tickets.ts), null for a ticket that is no good; nothing else counts */
    ticket?: string | null;
    /** a sign-in without anything a browser would send: only an app may ask like this (security.ts) */
    noBrowser?: true;
  };
}
