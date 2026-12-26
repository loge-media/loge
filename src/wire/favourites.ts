// Keep favourites (hybrid mode): a film someone marks as favourite in Jellyfin is added to Radarr and kept on disk; once
// the file is in the library, the stream entry of the same film is merged into it. A favourite that is a file in Jellyfin
// already (the user's own library, or one copied in by hand) is not downloaded again. Un-favouriting changes nothing.
import { isAdopted, storageLayout } from "../config.ts";
import { type Ctx, done, type Outcome, ok } from "../ctx.ts";
import { HttpError, json } from "../http.ts";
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
}

interface UserData {
  IsFavorite?: boolean;
  Played?: boolean;
  PlaybackPositionTicks?: number;
  LastPlayedDate?: string;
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

/**
 * Delete a film's stream entry in favour of its files, once every user has what they had on it on a file they can see.
 * Answers why it was not deleted. Everything is read before anything is written, and any error but "this user cannot see
 * it" (404) ends the job before the deletion; the next run tries again.
 */
async function replace(
  J: string,
  h: Record<string, string>,
  users: { Id: string }[],
  stream: Item,
  files: Item[],
): Promise<string | undefined> {
  const at = (item: Item, user: { Id: string }) => `${J}/UserItems/${item.Id}/UserData?userId=${user.Id}`;
  const read = (item: Item, user: { Id: string }) =>
    json<UserData>(at(item, user), { headers: h }).catch((e: unknown) => {
      if (e instanceof HttpError && e.status === 404) return undefined;
      throw e;
    });
  const carry: { to: string; data: UserData }[] = [];
  let seen = false;
  for (const u of users) {
    const from = await read(stream, u);
    if (!from) continue;
    seen = true;
    let file: { item: Item; has: UserData } | undefined;
    for (const item of files) {
      const has = await read(item, u);
      if (!has) continue;
      file = { item, has };
      break;
    }
    if (!file) return "a Jellyfin user may see it, but not the file";
    const { has } = file;
    const data: UserData = {
      ...(from.IsFavorite && !has.IsFavorite ? { IsFavorite: true } : {}),
      ...(from.Played && !has.Played ? { Played: true } : {}),
      ...(from.PlaybackPositionTicks && !has.PlaybackPositionTicks
        ? { PlaybackPositionTicks: from.PlaybackPositionTicks }
        : {}),
    };
    if (!Object.keys(data).length) continue;
    // "Continue watching" goes by it
    if (from.LastPlayedDate && !has.LastPlayedDate) data.LastPlayedDate = from.LastPlayedDate;
    carry.push({ to: at(file.item, u), data });
  }
  // a 404 for everyone says more about the question than about who may see what
  if (!seen) return "no Jellyfin user sees it";
  for (const { to, data } of carry) await json(to, { headers: h, body: data });
  await json(`${J}/Items/${stream.Id}`, { method: "DELETE", headers: h });
  return undefined;
}

const keptText = ([why, films]: [string, string[]]) =>
  `; kept the stream entry of ${films.slice(0, 3).join(", ")}${films.length > 3 ? ` and ${films.length - 3} more` : ""}: ${why}`;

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
  const kept = new Map<string, string[]>();

  // 1. A local file and a stream entry of the same film: keep the file, carry each user's favourite, played and resume
  // position over, drop the entry. Asked without a user, since one who may not see every film would hide some; the films
  // found here as files count as on disk for step 2.
  const onDisk = new Set<number>();
  const byTmdb = new Map<number, Item[]>();
  const all = `${J}/Items?Recursive=true&IncludeItemTypes=Movie&Fields=ProviderIds,Path`;
  for (const i of (await json<{ Items: Item[] }>(all, { headers: h, timeoutMs: 120_000 })).Items) {
    const t = tmdbOf(i);
    if (t) byTmdb.set(t, [...(byTmdb.get(t) ?? []), i]);
  }
  for (const [tmdb, group] of byTmdb) {
    const files = group.filter(isLocal);
    if (!files.length) continue;
    onDisk.add(tmdb);
    for (const st of group.filter(isStream)) {
      const name = `${st.Name} (${st.ProductionYear ?? "?"})`;
      const why = await replace(J, h, users, st, files);
      if (why) kept.set(why, [...(kept.get(why) ?? []), name]);
      else notes.push(`merged ${name}`);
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
  const already = (local ? ` (${local} already on disk)` : "") + [...kept].map(keptText).join("");
  return notes.length ? done(notes.join(", ") + already) : ok(`${favs.size} favourite film(s), all kept${already}`);
}
