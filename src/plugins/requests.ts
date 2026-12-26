// Requests: Seerr, connected to Jellyfin and (with downloads) Sonarr/Radarr. With the user's own Seerr or Jellyseerr
// adopted (UX5.1) Loge creates none and only adds missing Radarr/Sonarr servers to it.
import { need, vol } from "../catalog.ts";
import { isAdopted } from "../config.ts";
import { requesters } from "../wire/household.ts";
import * as seerr from "../wire/seerr.ts";
import { META } from "./meta.ts";
import type { Plugin } from "./types.ts";

export const requests: Plugin = {
  id: "requests",
  ...META.requests,
  // without Radarr or Sonarr a request would go nowhere (mode "Streaming only")
  app: (c) => ({ features: c.mode === "streaming" ? [] : ["requests"] }),
  services: (c) => {
    const ids = `${c.storage.uid}:${c.storage.gid}`;
    return [
      {
        id: "seerr",
        plugin: "requests",
        port: 5055,
        hostPort: 5055,
        health: "/api/v1/status",
        ownVolumes: ids,
        spec: {
          image: need("seerr"),
          env: { TZ: c.timezone },
          user: ids,
          init: true,
          mounts: [`${vol("seerr")}:/app/config`],
        },
      },
    ];
  },
  steps: (c) =>
    isAdopted(c, "seerr")
      ? [{ service: "seerr", id: "requestServers", step: "servers", needs: ["seerr", "jellyfin"], run: seerr.adopted }]
      : [
          {
            service: "seerr",
            id: "requestsSetup",
            step: "owner + libraries + servers",
            needs: ["seerr", "jellyfin"],
            run: seerr.setup,
          },
          // also for an empty list: whoever was removed last loses their rights
          ...(c.profiles
            ? [
                {
                  service: "seerr",
                  id: "householdRequests" as const,
                  step: "household profiles",
                  needs: ["seerr", "jellyfin"],
                  run: requesters,
                },
              ]
            : []),
        ],
  links: [{ service: "seerr", title: "Seerr" }],
  hosts: [{ service: "seerr", key: "seerr", target: "seerr:5055" }],
};
