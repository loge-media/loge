// Audiobooks and podcasts: Audiobookshelf (own apps for phones), files in <media>/Audiobooks and <media>/Podcasts.
import { need, vol } from "../catalog.ts";
import { storageLayout } from "../config.ts";
import * as abs from "../wire/audiobookshelf.ts";
import { META } from "./meta.ts";
import type { Plugin } from "./types.ts";

export const audiobooks: Plugin = {
  id: "audiobooks",
  ...META.audiobooks,
  services: (c) => {
    const ids = `${c.storage.uid}:${c.storage.gid}`;
    return [
      {
        id: "audiobookshelf",
        plugin: "audiobooks",
        port: 80,
        hostPort: 13378,
        health: "/healthcheck",
        ownVolumes: ids,
        spec: {
          image: need("audiobookshelf"),
          user: ids,
          env: { TZ: c.timezone },
          mounts: [
            `${vol("audiobookshelf")}:/config`,
            `${vol("audiobookshelf", "metadata")}:/metadata`,
            // the media mount only: podcasts are downloaded by Audiobookshelf itself
            ...storageLayout(c).mounts.filter((m) => m.endsWith(":/media")),
          ],
        },
      },
    ];
  },
  steps: [
    {
      service: "audiobookshelf",
      id: "bookLibraries",
      step: "root user + libraries",
      needs: ["audiobookshelf"],
      run: abs.setup,
    },
  ],
  links: [{ service: "audiobookshelf", title: "Audiobookshelf", hint: "apps: Audiobookshelf for Android/iOS" }],
  hosts: [{ service: "audiobookshelf", key: "audiobooks", target: "audiobookshelf:80" }],
};
