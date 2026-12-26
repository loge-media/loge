// Core: Jellyfin, always on.
import { need, vol } from "../catalog.ts";
import { storageLayout } from "../config.ts";
import type { Ctx } from "../ctx.ts";
import { debridJob, debridStep } from "../debrid.ts";
import { fronted } from "../front.ts";
import { audioLanguage } from "../wire/audio-language.ts";
import * as household from "../wire/household.ts";
import * as jf from "../wire/jellyfin.ts";
import { META } from "./meta.ts";
import type { Plugin } from "./types.ts";

const J = ["jellyfin"];

export const core: Plugin = {
  id: "core",
  ...META.core,
  // the player's pages: films for films, series for series and anime
  app: (c) => ({
    features: [
      ...(c.content.includes("movies") ? (["films"] as const) : []),
      ...(c.content.includes("series") || c.content.includes("anime") ? (["series"] as const) : []),
    ],
  }),
  services: (c) => {
    const hw = c.hardware.transcode;
    return [
      {
        id: "jellyfin",
        plugin: "core",
        port: 8096,
        hostPort: 8096,
        health: "/health",
        spec: {
          image: need("jellyfin"),
          env: { TZ: c.timezone, ...(hw === "nvenc" ? { NVIDIA_DRIVER_CAPABILITIES: "all" } : {}) },
          mounts: [
            `${vol("jellyfin")}:/config`,
            `${vol("jellyfin", "cache")}:/cache`,
            ...storageLayout(c).mounts.map((m) => `${m}:ro`),
          ],
          ...(hw === "vaapi" || hw === "qsv" ? { devices: ["/dev/dri"] } : {}),
          ...(hw === "nvenc" ? { gpus: "nvidia" as const } : {}),
        },
      },
    ];
  },
  steps: (c) => [
    // a debrid key the service rejects fails here, not later as a player error
    ...(c.sources.debrid
      ? [
          {
            service: c.sources.debrid.provider,
            id: "debridAccount" as const,
            step: "debrid account",
            needs: [],
            run: debridStep,
          },
        ]
      : []),
    { service: "jellyfin", id: "startupWizard", step: "startup wizard", needs: J, run: jf.wizard },
    { service: "jellyfin", id: "apiKey", step: "api key", needs: J, run: jf.apiKeyStep },
    // an adopted Jellyfin's server settings are the user's
    ...(c.adopt?.jellyfin
      ? []
      : [
          {
            service: "jellyfin",
            id: "metadataLocale" as const,
            step: "metadata language",
            needs: J,
            run: jf.metadataLocale,
          },
        ]),
    // Loge's own Jellyfin: its first user has the services' password (an adopted one: "user for Loge" below)
    ...(c.adopt?.jellyfin
      ? []
      : [{ service: "jellyfin", id: "appsLogin" as const, step: "login for apps", needs: J, run: jf.appsLogin }]),
    // an adopted Jellyfin has its own admin; Loge's Seerr signs in to it with Loge's (the user's own Seerr has its owner)
    ...(c.adopt?.jellyfin && c.plugins.includes("requests") && !c.adopt.seerr
      ? [{ service: "jellyfin", id: "logeUser" as const, step: "user for Loge", needs: J, run: jf.logeUser }]
      : []),
    // for the user Loge created: its own Jellyfin's first user, or the one it added to an adopted Jellyfin
    ...(!c.adopt?.jellyfin || (c.plugins.includes("requests") && !c.adopt.seerr)
      ? [{ service: "jellyfin", id: "subtitleMode" as const, step: "subtitle mode", needs: J, run: jf.subtitleMode }]
      : []),
    // behind Loge's Caddy: the visitor's real address, so tailnet visitors count as away from home
    ...(!c.adopt?.jellyfin && fronted(c)
      ? [
          {
            service: "jellyfin",
            id: "clientAddresses" as const,
            step: "client addresses",
            needs: J,
            run: jf.clientAddresses,
          },
        ]
      : []),
    // after the client addresses: "at home only" counts on them
    ...(c.profiles
      ? [
          {
            service: "jellyfin",
            id: "householdProfiles" as const,
            step: "household profiles",
            needs: J,
            run: household.profiles,
          },
        ]
      : []),
    // after the profiles, whose accounts it is for, too
    ...(!c.adopt?.jellyfin || c.profiles || (c.plugins.includes("requests") && !c.adopt.seerr)
      ? [{ service: "jellyfin", id: "audioLanguage" as const, step: "audio language", needs: J, run: audioLanguage }]
      : []),
    { service: "jellyfin", id: "disablePluginUpdates", step: "plugin updates off", needs: J, run: jf.pluginUpdatesOff },
    { service: "jellyfin", id: "libraries", step: "libraries", needs: J, run: jf.libraries },
    { service: "jellyfin", id: "transcoding", step: "transcoding", needs: J, run: jf.transcoding },
  ],
  jobs: (c) => [
    // premium runs out or a key is revoked long after the last Apply; ask the service once a day
    ...(c.sources.debrid
      ? [{ id: "debrid-account", title: "Check the debrid account", everyMinutes: 1440, needs: [], run: debridJob }]
      : []),
    ...(c.backup?.keep === 0
      ? []
      : [
          {
            id: "settings-backup",
            title: "Back up the settings",
            everyMinutes: 1440,
            needs: [],
            run: async (ctx: Ctx) => (await import("../backup.ts")).backupJob(ctx), // on demand: node:sqlite
          },
        ]),
  ],
  links: [{ service: "jellyfin", title: "Jellyfin" }],
  hosts: [{ service: "jellyfin", key: "jellyfin", target: "jellyfin:8096" }],
};
