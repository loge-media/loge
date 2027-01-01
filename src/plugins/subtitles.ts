// Subtitles: Bazarr next to Sonarr/Radarr, with the same /media paths so subtitle files land beside the video. With the
// user's own Bazarr adopted (UX5.1, only together with their Sonarr/Radarr) Loge creates none and only connects it.
import { need, vol } from "../catalog.ts";
import { isAdopted, storageLayout } from "../config.ts";
import * as bazarr from "../wire/bazarr.ts";
import { arrApps, META } from "./meta.ts";
import type { Plugin } from "./types.ts";

export const subtitles: Plugin = {
  id: "subtitles",
  ...META.subtitles,
  services: (c) => [
    {
      id: "bazarr",
      plugin: "subtitles",
      port: 6767,
      hostPort: 6767,
      health: "/",
      spec: {
        image: need("bazarr"),
        // Bazarr reads its own host name as a setting, and a Docker id such as 4251246e9407 or 9559998582e8 reads as a
        // number there: it then resets the setting and refuses the next settings change (#248). Its own name never does.
        hostname: "bazarr",
        env: { PUID: String(c.storage.uid), PGID: String(c.storage.gid), TZ: c.timezone },
        mounts: [`${vol("bazarr")}:/config`, ...storageLayout(c).mounts],
      },
    },
  ],
  steps: (c) => {
    const apps = arrApps(c.content);
    if (isAdopted(c, "bazarr"))
      return [
        {
          service: "bazarr",
          id: "subtitleConnection",
          step: "connection",
          needs: ["bazarr", ...apps],
          run: bazarr.adopted,
        },
      ];
    return [
      {
        service: "bazarr",
        id: "subtitleSetup",
        step: `${apps.join(" + ")} + languages`,
        needs: ["bazarr", ...apps],
        run: bazarr.setup,
      },
    ];
  },
  links: [{ service: "bazarr", title: "Bazarr", hint: "pick subtitle providers under Settings → Providers" }],
};
