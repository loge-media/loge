// Streaming: AIOStreams, and the Gelato plugin in Jellyfin that asks it for streams.
import { need, vol } from "../catalog.ts";
import * as aio from "../wire/aiostreams.ts";
import * as jf from "../wire/jellyfin.ts";
import { META } from "./meta.ts";
import type { Plugin } from "./types.ts";

export const streaming: Plugin = {
  id: "streaming",
  ...META.streaming,
  app: () => ({ features: ["streaming"] }),
  services: (c, s) => [
    {
      id: "aiostreams",
      plugin: "streaming",
      port: 3000,
      hostPort: 3000,
      health: "/api/v1/status",
      spec: {
        image: need("aiostreams"),
        env: {
          TZ: c.timezone,
          BASE_URL: "http://aiostreams:3000",
          // Encrypts stored user configs: generated once, never rotated.
          SECRET_KEY: s.aiostreamsSecret(),
          DATABASE_URI: "sqlite://./data/db.sqlite",
        },
        mounts: [`${vol("aiostreams")}:/app/data`],
      },
    },
  ],
  steps: [
    { service: "aiostreams", id: "streamUser", step: "user + config", needs: ["aiostreams"], run: aio.user },
    {
      service: "jellyfin",
      id: "gelatoPlugin",
      step: "gelato plugin",
      needs: ["jellyfin", "aiostreams"],
      run: (c) => jf.installPlugin(c, "gelato"),
    },
    {
      service: "jellyfin",
      id: "gelatoConfig",
      step: "gelato config",
      needs: ["jellyfin", "aiostreams"],
      run: (c) => jf.gelato(c, aio.manifestUrl(c)),
    },
  ],
};
