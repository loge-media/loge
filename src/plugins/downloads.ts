// Downloads: Prowlarr → Sonarr/Radarr → rdt-client (debrid) or qBittorrent, FlareSolverr, Recyclarr (TRaSH profiles).
import { need, type Service, vol } from "../catalog.ts";
import { downloadClient, storageLayout, usesVpn } from "../config.ts";
import { fronted } from "../front.ts";
import * as arr from "../wire/arr.ts";
import { downloadHealth } from "../wire/arrhealth.ts";
import * as dl from "../wire/downloads.ts";
import * as jf from "../wire/jellyfin.ts";
import * as rc from "../wire/recyclarr.ts";
import { preseedVpn, throughVpn, vpnJob, vpnService } from "../wire/vpn.ts";
import { arrApps, META } from "./meta.ts";
import type { Plugin, Step } from "./types.ts";

export const downloads: Plugin = {
  id: "downloads",
  ...META.downloads,
  services: (c, s) => {
    const ids = `${c.storage.uid}:${c.storage.gid}`;
    const lsio = { PUID: String(c.storage.uid), PGID: String(c.storage.gid), TZ: c.timezone };
    const st = storageLayout(c);
    const arrSvc = (id: "prowlarr" | "sonarr" | "radarr", port: number, media: boolean): Service => {
      const P = id.toUpperCase();
      return {
        id,
        plugin: "downloads",
        port,
        hostPort: port,
        health: "/ping",
        spec: {
          image: need(id),
          env: {
            ...lsio,
            // Pre-seeded so every service knows every key from the first start (no read-back from config.xml).
            [`${P}__AUTH__APIKEY`]: s.apiKey(id),
            // Their own login is always on, also behind Caddy and the Loge session (src/front.ts): Caddy guards the
            // host port only, and the loge network must not be a way around the login (#27).
            [`${P}__AUTH__METHOD`]: "Forms",
            [`${P}__AUTH__REQUIRED`]: "Enabled",
            [`${P}__LOG__ANALYTICSENABLED`]: "False",
          },
          mounts: [`${vol(id)}:/config`, ...(media ? st.mounts : [])],
        },
      };
    };
    const client: Service =
      downloadClient(c) === "rdtclient"
        ? {
            id: "rdtclient",
            plugin: "downloads",
            port: 6500,
            hostPort: 6500,
            health: "/",
            spec: { image: need("rdtclient"), env: lsio, mounts: [`${vol("rdtclient")}:/data/db`, ...st.mounts] },
          }
        : {
            id: "qbittorrent",
            plugin: "downloads",
            port: 8081,
            hostPort: 8081,
            health: "/",
            ...(usesVpn(c) ? { via: "vpn" } : {}),
            spec: {
              image: need("qbittorrent"),
              env: { ...lsio, WEBUI_PORT: "8081", TORRENTING_PORT: "6881" },
              mounts: [`${vol("qbittorrent")}:/config`, ...st.mounts],
            },
          };
    const apps = arrApps(c.content);
    return [
      arrSvc("prowlarr", 9696, false),
      ...(apps.includes("sonarr") ? [arrSvc("sonarr", 8989, true)] : []),
      ...(apps.includes("radarr") ? [arrSvc("radarr", 7878, true)] : []),
      {
        id: "flaresolverr",
        plugin: "downloads",
        port: 8191,
        health: "/",
        spec: { image: need("flaresolverr"), env: { TZ: c.timezone, LOG_LEVEL: "info" } },
      },
      // before qBittorrent, which lives in its network; behind Caddy it publishes nothing on the host (src/front.ts)
      ...(client.via ? [vpnService(c, s, [{ id: client.id, ports: fronted(c) ? {} : { "8081": "8081/tcp" } }])] : []),
      client,
      {
        id: "recyclarr",
        plugin: "downloads",
        ownVolumes: ids,
        spec: {
          image: need("recyclarr"),
          user: ids,
          env: {
            TZ: c.timezone,
            CRON_SCHEDULE: "15 4 * * *",
            ...Object.fromEntries(apps.map((a) => [`${a.toUpperCase()}_API_KEY`, s.apiKey(a)])),
          },
          mounts: [`${vol("recyclarr")}:/config`],
        },
      },
    ];
  },
  preseed: async (ctx, svc, id) => {
    if (svc.id === "qbittorrent") await dl.preseedQbit(ctx, id);
    if (svc.id === "vpn") await preseedVpn(ctx, id);
  },
  steps: (c) => {
    const apps = arrApps(c.content);
    return [
      { service: "rdtclient", id: "rdtSetup", step: "admin + debrid + paths", needs: ["rdtclient"], run: dl.rdtclient },
      { service: "qbittorrent", id: "login", step: "login", needs: ["qbittorrent"], run: dl.qbittorrent },
      { service: "qbittorrent", id: "tunnel", step: "network", needs: ["qbittorrent"], run: dl.qbittorrentNetwork },
      {
        service: "vpn",
        id: "tunnel",
        step: "downloads go through it",
        needs: ["vpn", "qbittorrent"],
        run: (c) => throughVpn(c),
      },
      { service: "prowlarr", id: "login", step: "login", needs: ["prowlarr"], run: (c) => arr.login(c, "prowlarr") },
      {
        service: "prowlarr",
        id: "proxy",
        step: "flaresolverr proxy",
        needs: ["prowlarr", "flaresolverr"],
        run: arr.flaresolverr,
      },
      {
        service: "prowlarr",
        id: "apps",
        step: `apps ${apps.join(" + ")}`,
        needs: ["prowlarr", ...apps],
        run: arr.apps,
      },
      { service: "prowlarr", id: "indexers", step: "indexers", needs: ["prowlarr"], run: arr.indexers },
      ...apps.flatMap((a): Step[] => [
        { service: a, id: "login", step: "login", needs: [a], run: (c) => arr.login(c, a) },
        { service: a, id: "rootFolder", step: "root folder", needs: [a], run: (c) => arr.rootFolder(c, a) },
        { service: a, id: "naming", step: "naming", needs: [a], run: (c) => arr.naming(c, a) },
        {
          service: a,
          id: "downloadClient",
          step: "download client",
          needs: [a],
          run: (c) => arr.downloadClientStep(c, a),
        },
        {
          service: a,
          id: "jellyfinNotify",
          step: "jellyfin updates",
          needs: [a, "jellyfin"],
          run: async (c) => arr.jellyfinNotify(c, a, await jf.apiKey(c)),
        },
      ]),
      { service: "recyclarr", id: "profiles", step: "trash profiles", needs: ["recyclarr", ...apps], run: rc.sync },
    ];
  },
  jobs: (c) => [
    {
      id: "first-imports",
      title: "Show first downloads in Jellyfin",
      everyMinutes: 5,
      needs: ["jellyfin", ...arrApps(c.content)],
      run: jf.firstImports,
    },
    {
      id: "download-health",
      title: "Check the download apps",
      everyMinutes: 60,
      needs: ["prowlarr", ...arrApps(c.content)],
      run: downloadHealth,
    },
    ...(usesVpn(c)
      ? [
          {
            id: "vpn",
            title: "Check that downloads go through the VPN",
            everyMinutes: 5,
            needs: ["vpn", "qbittorrent"],
            timeoutMinutes: 5,
            run: vpnJob,
          },
        ]
      : []),
  ],
  links: [
    { service: "prowlarr", title: "Prowlarr" },
    { service: "sonarr", title: "Sonarr" },
    { service: "radarr", title: "Radarr" },
    { service: "rdtclient", title: "rdt-client" },
    { service: "qbittorrent", title: "qBittorrent" },
  ],
};
