// A plugin manifest: the containers a plugin needs, how they are wired, and what the controller does for it later.
import type { Service } from "../catalog.ts";
import type { Config } from "../config.ts";
import type { Ctx, Outcome, Secrets } from "../ctx.ts";
import type { Feature } from "../player/contracts.ts";
import type { PluginId, PluginMeta } from "./meta.ts";

/** Stable within a service. The step text is for people and can change with the configuration. */
export type StepId =
  | "apiKey"
  | "apps"
  | "appsLogin"
  | "audioLanguage"
  | "bookLibraries"
  | "clientAddresses"
  | "debridAccount"
  | "disablePluginUpdates"
  | "downloadClient"
  | "gelatoConfig"
  | "gelatoPlugin"
  | "householdProfiles"
  | "householdRequests"
  | "indexers"
  | "jellyfinNotify"
  | "libraries"
  | "logeUser"
  | "login"
  | "metadataLocale"
  | "naming"
  | "playerConnect"
  | "profiles"
  | "proxy"
  | "rdtSetup"
  | "removeServe"
  | "requestServers"
  | "requestsSetup"
  | "rootFolder"
  | "serve"
  | "startupWizard"
  | "streamUser"
  | "subtitleConnection"
  | "subtitleMode"
  | "subtitleSetup"
  | "transcoding";

export interface Step {
  id: StepId;
  service: string;
  step: string;
  /** services that must be healthy for this step to run */
  needs: string[];
  run: (ctx: Ctx) => Promise<Outcome>;
}

/** Periodic work the controller process does for a plugin (no extra container). */
export interface Job {
  id: string;
  title: string;
  everyMinutes: number;
  /** services that must exist; the job is skipped while one of them is missing */
  needs: string[];
  /** when a run counts as hung (default 30) */
  timeoutMinutes?: number;
  run: (ctx: Ctx) => Promise<Outcome>;
}

/** A web UI the user may want to open (Services page). */
export interface Link {
  service: string;
  title: string;
  /** path on the service's port */
  path?: string;
  /** what to do there */
  hint?: string;
}

/** A host name Caddy serves below the user's domain. */
export interface Host {
  service: string;
  /** key in access.hosts */
  key: keyof Config["access"]["hosts"];
  target: string;
}

export interface Plugin extends PluginMeta {
  id: PluginId | "access" | "tailnet";
  /** default: the plugin is in `plugins:` */
  active?: (c: Config) => boolean;
  services: (c: Config, s: Secrets) => Service[];
  /** a list, or one built from the config (e.g. only the *arr apps the content needs) */
  steps?: Step[] | ((c: Config) => Step[]);
  /** files written into a new container before its first start */
  preseed?: (ctx: Ctx, svc: Service, id: string) => Promise<void>;
  jobs?: Job[] | ((c: Config) => Job[]);
  links?: Link[];
  hosts?: Host[];
  /**
   * What this plugin adds to the player (docs/player.md §2.6): features the SPA switches pages and buttons on by, and
   * (B2.4) tabs by id. The page behind an id is compiled into the SPA; nothing is loaded from outside.
   */
  app?: (c: Config) => { features?: Feature[]; nav?: { id: string; order: number }[] };
}
