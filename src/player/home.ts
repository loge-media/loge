// The rows of the start page from the library: what was started, what comes next, what is new. The suggestions ask for
// them too, to leave out what the page shows already.
import type { Context } from "hono";
import { asUser, CARD_FIELDS, has, kinds } from "./as-user.ts";
import type { Dto } from "./jellyfin-map.ts";
import type { AppEnv, Services } from "./services.ts";

const none = Promise.resolve([] as Dto[]);

/** Below so many titles the last ones watched are looked for further back. */
const FEW = 4;
const FURTHER = 300;

export async function homeLists(s: Services, c: Context<AppEnv>) {
  const { list } = asUser(s, c);
  const films = has(c, "films");
  const series = has(c, "series");
  const playable = kinds(c, ["Movie", "Episode"]);
  // A series marked as watched is many episodes at once, and they would be the only ones here.
  const lastPlayed = async () => {
    const query = {
      IncludeItemTypes: playable,
      Recursive: true,
      SortBy: "DatePlayed",
      SortOrder: "Descending",
      Fields: "Genres,ProviderIds",
    };
    const last = await list("/Items", { ...query, Limit: 24 });
    if (last.length < 24 || new Set(last.map((d) => d.SeriesId ?? d.Id)).size >= FEW) return last;
    return [...last, ...(await list("/Items", { ...query, StartIndex: 24, Limit: FURTHER }).catch(() => []))];
  };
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
    playable ? lastPlayed() : none,
  ]);
  return { resume, nextUp, latestFilms, latestSeries, played };
}
