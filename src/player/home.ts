// The rows of the start page from the library: what was started, what comes next, what is new. The suggestions ask for
// them too, to leave out what the page shows already.
import type { Context } from "hono";
import { asUser, CARD_FIELDS, has, kinds } from "./as-user.ts";
import type { Dto } from "./jellyfin-map.ts";
import type { AppEnv, Services } from "./services.ts";

const none = Promise.resolve([] as Dto[]);

export async function homeLists(s: Services, c: Context<AppEnv>) {
  const { list } = asUser(s, c);
  const films = has(c, "films");
  const series = has(c, "series");
  const playable = kinds(c, ["Movie", "Episode"]);
  const [resume, nextUp, latestFilms, latestSeries, played] = await Promise.all([
    playable
      ? list("/UserItems/Resume", {
          MediaTypes: "Video",
          IncludeItemTypes: playable,
          Limit: 12,
          Fields: "Overview,Genres,ProviderIds",
        })
      : none,
    series
      ? list("/Shows/NextUp", { Limit: 12, EnableResumable: false, EnableRewatching: false, Fields: "Overview" })
      : none,
    films
      ? list("/Items/Latest", { IncludeItemTypes: "Movie", Limit: 18, Fields: "Overview,Genres,ProviderIds" })
      : none,
    series
      ? list("/Items", {
          IncludeItemTypes: "Series",
          Recursive: true,
          SortBy: "DateLastContentAdded",
          SortOrder: "Descending",
          Limit: 18,
          Fields: `Overview,${CARD_FIELDS}`,
        })
      : none,
    playable
      ? list("/Items", {
          IncludeItemTypes: playable,
          Recursive: true,
          SortBy: "DatePlayed",
          SortOrder: "Descending",
          Limit: 24,
          Fields: "Genres,ProviderIds",
        })
      : none,
  ]);
  return { resume, nextUp, latestFilms, latestSeries, played };
}
