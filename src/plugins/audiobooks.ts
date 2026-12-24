// Audiobooks and podcasts: Audiobookshelf (own apps for phones), files in <media>/Audiobooks and <media>/Podcasts.
import { need, vol } from "../catalog.ts";
import { storageLayout } from "../config.ts";
import * as abs from "../wire/audiobookshelf.ts";
import { META } from "./meta.ts";
import type { Plugin } from "./types.ts";

/**
 * Audiobookshelf listens here inside its container (its image says 80). It runs as the storage user, and binding a port
 * below 1024 as a user other than root needs `net.ipv4.ip_unprivileged_port_start=0`, which Docker sets per container
 * only on kernels from 4.11 on. On older ones (a Synology DS920+ has 4.4) it ends with "listen EACCES … :80". The same
 * number as its LAN port, which Caddy serves; the container itself publishes nothing.
 */
export const AUDIOBOOKSHELF_PORT = 13378;

export const audiobooks: Plugin = {
  id: "audiobooks",
  ...META.audiobooks,
  services: (c) => {
    const ids = `${c.storage.uid}:${c.storage.gid}`;
    return [
      {
        id: "audiobookshelf",
        plugin: "audiobooks",
        port: AUDIOBOOKSHELF_PORT,
        hostPort: 13378,
        health: "/healthcheck",
        ownVolumes: ids,
        spec: {
          image: need("audiobookshelf"),
          user: ids,
          env: { TZ: c.timezone, PORT: String(AUDIOBOOKSHELF_PORT) },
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
  hosts: [{ service: "audiobookshelf", key: "audiobooks", target: `audiobookshelf:${AUDIOBOOKSHELF_PORT}` }],
};
