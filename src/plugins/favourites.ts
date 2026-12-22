// Keep favourites (hybrid): no container of its own, a job in the controller every 5 minutes.
import * as fav from "../wire/favourites.ts";
import { META } from "./meta.ts";
import type { Plugin } from "./types.ts";

export const favourites: Plugin = {
  id: "favourites",
  ...META.favourites,
  app: () => ({ features: ["keep"] }),
  services: () => [],
  jobs: [{ id: "favourites", title: "Keep favourites", everyMinutes: 5, needs: ["jellyfin", "radarr"], run: fav.sync }],
};
