// The player (B2.3, docs/player.md §0.3 and §2): Loge's own app for films, series and requests. A second process,
// `loge player`, in its own container from Loge's own image: no Docker socket, no /data of the controller, read-only,
// every capability dropped. Caddy serves it on 8090 (and play.<domain>, and the tailnet); in mode "existing proxy" the
// container publishes 8090 itself. Its internal listener (8091, the settings and the panel's hand-off) is never
// published on a server and never routed by Caddy.
import { existsSync } from "node:fs";
import { refreshHome } from "../addresses.ts";
import { type Service, vol } from "../catalog.ts";
import type { Ctx } from "../ctx.ts";
import { DISCOVERY, hostProblem } from "../discovery.ts";
import { lanPort } from "../front.ts";
import { ownImage } from "../own-image.ts";
import { API_VERSION, PLAYER_PORT } from "../player/contracts.ts";
import { serverId } from "../player/server-id.ts";
import { hex } from "../secrets.ts";
import * as history from "../wire/history.ts";
import * as wire from "../wire/player.ts";
import { META } from "./meta.ts";
import type { Plugin } from "./types.ts";

export { PLAYER_PORT };
export const PLAYER_INTERNAL_PORT = 8091;
/** uid:gid the player runs as (the image's `node` user); its volume belongs to it */
const IDS = "1000:1000";

const HEALTH = `fetch("http://127.0.0.1:${PLAYER_PORT}/api/health/live").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))`;

/**
 * Says where the player is in the home network (docs/player.md §2.4.2). The only container on the host's own network: a
 * search does not reach into a Docker network. So it gets nothing it could give away, and no right it does not need.
 */
const announcer = (image: string, id: string): Service => ({
  id: DISCOVERY,
  plugin: "player",
  hostNetwork: true,
  optional: true,
  spec: {
    image,
    cmd: ["announce"],
    user: IDS,
    readOnly: true,
    capDrop: ["ALL"],
    noNewPrivileges: true,
    // the image has a volume at /data: covered, or Docker makes a new writable one with every container
    tmpfs: { "/tmp": "rw,noexec,nosuid,size=1m", "/data": "ro,noexec,nosuid,size=4k" },
    // the image's own check asks the panel, which on this network is another container's
    healthcheck: { test: ["NONE"], intervalSeconds: 0, timeoutSeconds: 0, retries: 0 },
    env: {
      LOGE_ANNOUNCE_ID: id,
      LOGE_ANNOUNCE_PORT: String(PLAYER_PORT),
      LOGE_ANNOUNCE_API: String(API_VERSION),
    },
  },
});

export const player: Plugin = {
  id: "player",
  ...META.player,
  services: (c, s) => {
    const image = ownImage();
    // no image (development without LOGE_PLAYER_IMAGE): no container; the run says so (src/engine.ts)
    if (!image) return [];
    // Over IPv6 Docker puts an address of its own in place of the visitor's, the same one a proxy on this host has. A
    // stranger who gets at the port that way must not pass for the proxy the user trusts, so it is on IPv4 only then.
    // Who names an IPv6 address has given Docker IPv6, where every visitor keeps their own address.
    const named = (c.access.mode === "proxy" && c.player?.trustedProxies) || [];
    const v4 = named.length > 0 && !named.some((p) => p.includes(":"));
    const ports = {
      ...(v4 ? { [lanPort(PLAYER_PORT)]: `${PLAYER_PORT}/tcp` } : {}),
      // A controller outside a container (development) reaches the internal listener on the host's loopback only.
      ...(existsSync("/.dockerenv") ? {} : { [`127.0.0.1:${PLAYER_INTERNAL_PORT}`]: `${PLAYER_INTERNAL_PORT}/tcp` }),
    };
    return [
      {
        id: "player",
        plugin: "player",
        port: PLAYER_PORT,
        ...(v4 ? { lanPort: PLAYER_PORT } : { hostPort: PLAYER_PORT }),
        health: "/api/health/live",
        ownVolumes: IDS,
        ...(Object.keys(ports).length ? { ports } : {}),
        spec: {
          image,
          cmd: ["player"],
          user: IDS,
          readOnly: true,
          capDrop: ["ALL"],
          tmpfs: { "/tmp": "rw,noexec,nosuid,size=16m" },
          healthcheck: { test: ["CMD", "node", "-e", HEALTH], intervalSeconds: 30, timeoutSeconds: 5, retries: 3 },
          env: {
            TZ: c.timezone,
            LOGE_PLAYER_DATA: "/data",
            LOGE_PLAYER_DOWNLOADS: "/downloads",
            LOGE_PLAYER_TOKEN: s.get(wire.TOKEN, () => hex(32)),
          },
          // `cache`: gigabytes nobody misses, so no update copies them (src/update.ts)
          mounts: [`${vol("player", "data")}:/data`, `${vol("player", "cache")}:/downloads`],
        },
      },
      ...(c.access.discovery && !hostProblem() ? [announcer(image, serverId(s.get(wire.SESSION, () => hex(32))))] : []),
    ];
  },
  steps: [
    { id: "playerConnect", service: "player", step: "connect", needs: ["player", "jellyfin"], run: wire.connect },
  ],
  jobs: () => [
    {
      id: "watch-history",
      title: "Note in the player who watched what",
      everyMinutes: 5,
      needs: ["jellyfin", "player"],
      run: history.sync,
    },
    // Loge Desktop has neither the image nor another device to tell
    ...(ownImage()
      ? [
          {
            id: "player-addresses",
            title: "Keep the apps' address of this server up to date",
            everyMinutes: 15,
            needs: ["player"],
            run: (ctx: Ctx) => refreshHome(ctx),
          },
        ]
      : []),
  ],
  links: [{ service: "player", title: "Loge player", hint: "films and series for everyone in your household" }],
  hosts: [{ service: "player", key: "player", target: `player:${PLAYER_PORT}` }],
};
