// Keep favourites (hybrid mode): a film someone marks as favourite in Jellyfin is added to Radarr and kept on disk; once
// the file is in the library, the stream entry of the same film is merged into it. A favourite that is a file in Jellyfin
// already (the user's own library, or one copied in by hand) is not downloaded again. Un-favouriting changes nothing.
import { isAdopted, storageLayout } from "../config.ts";
import { type Ctx, done, type Outcome, ok } from "../ctx.ts";
import { json } from "../http.ts";
import { arrClient } from "./arr.ts";
import { notKept } from "./household.ts";
import { apiKey, jfHeaders } from "./jellyfin.ts";
import { qualityPreset } from "./recyclarr.ts";

const TAG = "favorite";

interface Item {
  Id: string;
  Name: string;
  ProductionYear?: number;
  Path?: string;
  ProviderIds?: Record<string, string>;
  UserData?: { IsFavorite?: boolean; Played?: boolean };
}

const tmdbOf = (i: Item) => {
  const t = i.ProviderIds?.Tmdb;
  return t && /^\d+$/.test(t) ? Number(t) : undefined;
};
/**
 * Gelato's stream entries have a gelato:// path (or one in its folders). A `.strm` file only holds the address Jellyfin
 * plays from, so the film is not on disk either. Anything else with a path is a file.
 */
const isStream = (i: Item) => (i.Path ?? "").startsWith("gelato://");
const isLocal = (i: Item) =>
  !!i.Path && !isStream(i) && !i.Path.startsWith("/config/gelato/") && !/\.strm$/i.test(i.Path);

export async function sync(ctx: Ctx): Promise<Outcome> {
  const J = ctx.url("jellyfin");
  const h = jfHeaders(await apiKey(ctx));
  const users = await json<{ Id: string; Name: string }[]>(`${J}/Users`, { headers: h });
  const items = async (uid: string, extra: string) =>
    (
      await json<{ Items: Item[] }>(
        `${J}/Users/${uid}/Items?Recursive=true&IncludeItemTypes=Movie&Fields=ProviderIds,Path&EnableUserData=true${extra}`,
        { headers: h, timeoutMs: 120_000 },
      )
    ).Items;
  const notes: string[] = [];

  // 1. A local file and a stream entry of the same film: keep the file, carry favourite/played over, drop the entry.
  // Only the first user's view; the films found there as files count as on disk for step 2.
  const onDisk = new Set<number>();
  const first = users[0];
  if (first) {
    const byTmdb = new Map<number, Item[]>();
    for (const i of await items(first.Id, "")) {
      const t = tmdbOf(i);
      if (t) byTmdb.set(t, [...(byTmdb.get(t) ?? []), i]);
    }
    for (const [tmdb, group] of byTmdb) {
      const local = group.find(isLocal);
      if (!local) continue;
      onDisk.add(tmdb);
      for (const st of group.filter(isStream)) {
        for (const u of users) {
          const ud = (await json<Item>(`${J}/Users/${u.Id}/Items/${st.Id}`, { headers: h })).UserData ?? {};
          if (ud.IsFavorite) await json(`${J}/UserFavoriteItems/${local.Id}?userId=${u.Id}`, { headers: h, body: {} });
          if (ud.Played) await json(`${J}/UserPlayedItems/${local.Id}?userId=${u.Id}`, { headers: h, body: {} });
        }
        await json(`${J}/Items/${st.Id}`, { method: "DELETE", headers: h });
        notes.push(`merged ${st.Name} (${st.ProductionYear ?? "?"})`);
      }
    }
  }

  // 2. Favourite films of every user that Radarr does not have yet and that are not on disk, except of the profiles that
  // may not add titles without asking.
  const favs = new Map<number, Item>();
  const skip = notKept(ctx);
  for (const u of users.filter((x) => !skip.has(x.Id)))
    for (const i of await items(u.Id, "&Filters=IsFavorite")) {
      const t = tmdbOf(i);
      if (t && !favs.has(t)) favs.set(t, i);
    }
  const r = arrClient(ctx, "radarr");
  const have = new Set((await r.get<{ tmdbId: number }[]>("/movie")).map((m) => m.tmdbId));
  const missing = [...favs].filter(([t]) => !have.has(t));
  const todo = missing.filter(([t]) => !onDisk.has(t));
  const local = missing.length - todo.length;
  if (todo.length) {
    const profileName = qualityPreset(ctx.config.presets.quality).radarr.name;
    const own = !isAdopted(ctx.config, "radarr");
    const profiles = await r.get<{ id: number; name: string }[]>("/qualityprofile");
    // the user's own Radarr has no Recyclarr profiles from Loge: its first profile and root folder
    const profile = profiles.find((p) => p.name === profileName) ?? (own ? undefined : profiles[0]);
    if (!profile) throw new Error(`Radarr has no quality profile "${profileName}" yet (Recyclarr runs first)`);
    const root = own
      ? storageLayout(ctx.config).movies
      : (await r.get<{ path: string }[]>("/rootfolder"))[0]?.path.replace(/\/+$/, "");
    if (!root) throw new Error("your Radarr has no root folder yet (Settings → Media Management)");
    const tags = await r.get<{ id: number; label: string }[]>("/tag");
    const tag = tags.find((t) => t.label === TAG)?.id ?? (await r.post<{ id: number }>("/tag", { label: TAG })).id;
    const failed: string[] = [];
    for (const [tmdb, i] of todo) {
      try {
        const m = await r.get<Record<string, unknown>>(`/movie/lookup/tmdb?tmdbId=${tmdb}`);
        await r.post("/movie", {
          ...m,
          qualityProfileId: profile.id,
          rootFolderPath: root,
          monitored: true,
          minimumAvailability: "released",
          tags: [tag],
          addOptions: { searchForMovie: true, monitor: "movieOnly" },
        });
        notes.push(`added ${i.Name} (${i.ProductionYear ?? "?"})`);
      } catch (e) {
        failed.push(`${i.Name}: ${(e as Error).message}`);
      }
    }
    if (failed.length) throw new Error(`${notes.length ? `${notes.join(", ")}; ` : ""}failed ${failed.join("; ")}`);
  }
  const already = local ? ` (${local} already on disk)` : "";
  return notes.length ? done(notes.join(", ") + already) : ok(`${favs.size} favourite film(s), all kept${already}`);
}
