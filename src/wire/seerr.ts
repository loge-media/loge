// Seerr: owner via the Jellyfin admin login, libraries, Radarr/Sonarr servers, then mark setup done.
// The user's own Seerr or Jellyseerr (adopted, UX5.1) keeps its owner, users, libraries and settings: Loge only adds a
// Radarr/Sonarr server where none of its servers is the one Loge uses (`adopted` below).

import { endpoints, jellyfinPath, peer, peerFrom } from "../adopt.ts";
import { downloadsAdopted, isAdopted, storageLayout } from "../config.ts";
import { type Ctx, done, type Outcome, ok } from "../ctx.ts";
import { HttpError, http, json } from "../http.ts";
import { arrApps } from "../plugins/meta.ts";
import { arrClient, profiles } from "./arr.ts";
import { virtualFolders } from "./jellyfin.ts";
import { qualityPreset } from "./recyclarr.ts";

const JELLYFIN = 2; // Seerr's MediaServerType

/** Seerr's API key, read once through an owner session (the first Jellyfin login becomes owner). */
async function apiKey(ctx: Ctx): Promise<string> {
  const S = ctx.url("seerr");
  if (ctx.secrets.has("seerr.apikey")) {
    const k = ctx.secrets.get("seerr.apikey");
    if ((await http(`${S}/api/v1/settings/main`, { headers: { "X-Api-Key": k } })).status === 200) return k;
  }
  const creds = { username: ctx.config.admin.user, password: ctx.secrets.servicePassword() };
  const pub = await json<{ initialized: boolean; mediaServerType: number }>(`${S}/api/v1/settings/public`);
  const jf = peer(ctx, "jellyfin", 8096);
  const first = {
    ...creds,
    hostname: jf.host,
    port: jf.port,
    useSsl: false,
    urlBase: jf.urlBase,
    email: `${creds.username}@loge.invalid`,
    serverType: JELLYFIN,
  };
  let res = await http(`${S}/api/v1/auth/jellyfin`, { body: pub.mediaServerType === JELLYFIN ? creds : first });
  // Jellyfin already configured (owner exists) → plain login.
  if (res.status !== 200) res = await http(`${S}/api/v1/auth/jellyfin`, { body: creds });
  if (res.status !== 200) throw new Error(`Seerr login via Jellyfin: ${res.status} ${res.text.slice(0, 200)}`);
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const main = await json<{ apiKey: string }>(`${S}/api/v1/settings/main`, { headers: { Cookie: cookie } });
  ctx.secrets.set("seerr.apikey", main.apiKey);
  return main.apiKey;
}

function client(ctx: Ctx, key: string) {
  const S = `${ctx.url("seerr")}/api/v1`;
  const headers = { "X-Api-Key": key };
  return {
    get: <T>(p: string) => json<T>(S + p, { headers }),
    post: <T>(p: string, body?: unknown) => json<T>(S + p, { headers, body: body ?? {}, method: "POST" }),
    put: <T>(p: string, body: unknown) => json<T>(S + p, { headers, body, method: "PUT" }),
    del: (p: string) => json(S + p, { headers, method: "DELETE" }),
  };
}

export async function setup(ctx: Ctx): Promise<Outcome> {
  const hadKey = ctx.secrets.has("seerr.apikey");
  const c = client(ctx, await apiKey(ctx));
  const changes: string[] = hadKey ? [] : ["owner"];

  const main = await c.get<Record<string, unknown>>("/settings/main");
  const { language, country } = ctx.config.locale;
  if (main.locale !== language || main.discoverRegion !== country || main.streamingRegion !== country) {
    await c.post("/settings/main", { locale: language, discoverRegion: country, streamingRegion: country });
    changes.push("locale");
  }

  // Libraries: only the local ones. With Gelato's stream libraries enabled, every streamable title would count as
  // "available" and could no longer be requested for download.
  const stream = new Set(
    (await virtualFolders(ctx))
      .filter((f) => f.Locations.some((l) => l.startsWith("/config/gelato")))
      .map((f) => f.ItemId),
  );
  // a Jellyfin without libraries (an adopted one, set up but still empty) is answered with 404 SYNC_ERROR_NO_LIBRARIES
  const libs = await c
    .post<{ id: string; name: string; enabled: boolean }[]>("/settings/jellyfin/library/sync")
    .catch((e: unknown) => {
      if (e instanceof HttpError && e.status === 404 && /NO_LIBRARIES/.test(e.body)) return [];
      throw e;
    });
  const flip = libs.filter((l) => l.enabled === stream.has(l.id));
  for (const l of flip) await c.put(`/settings/jellyfin/library/${l.id}`, { enabled: !stream.has(l.id) });
  if (flip.length)
    changes.push(
      `libraries ${libs
        .filter((l) => !stream.has(l.id))
        .map((l) => l.name)
        .join(", ")}`,
    );
  if (ctx.config.plugins.includes("downloads")) changes.push(...(await arrServers(ctx, c)));

  const pub = await json<{ initialized: boolean }>(`${ctx.url("seerr")}/api/v1/settings/public`);
  if (!pub.initialized) {
    await c.post("/settings/initialize");
    changes.push("initialized");
  }
  return changes.length ? done(changes.join(", ")) : ok("owner, libraries, servers");
}

interface ArrServer {
  id: number;
  name: string;
  hostname: string;
  port: number;
  apiKey: string;
  baseUrl?: string;
  activeProfileId: number;
  activeDirectory: string;
  is4k: boolean;
  isDefault: boolean;
}

const TITLE = { radarr: "Radarr", sonarr: "Sonarr" } as const;
const APPS = [
  ["radarr", 7878],
  ["sonarr", 8989],
] as const;

/** Where requests for this app go: its quality profile and folder. */
async function target(
  ctx: Ctx,
  app: "radarr" | "sonarr",
): Promise<{ prof: { id: number; name: string }; dir: string }> {
  const st = storageLayout(ctx.config);
  // the user's own Radarr/Sonarr: its own (first) root folder, not Loge's layout
  const dir = isAdopted(ctx.config, app) ? await firstRootFolder(ctx, app) : app === "radarr" ? st.movies : st.tv;
  const ps = await profiles(ctx, app);
  // Prefer the TRaSH profile from Recyclarr; fall back to the first one if the sync has not run.
  const prof = ps.find((p) => p.name === qualityPreset(ctx.config.presets.quality)[app].name) ?? ps[0];
  if (!prof) throw new Error(`${app} has no quality profiles`);
  return { prof, dir };
}

/** A server entry as Seerr's settings API takes it. */
function serverBody(
  ctx: Ctx,
  app: "radarr" | "sonarr",
  name: string,
  at: { host: string; port: number; urlBase: string },
  to: Awaited<ReturnType<typeof target>>,
  isDefault: boolean,
): Record<string, unknown> {
  return {
    name,
    hostname: at.host,
    port: at.port,
    apiKey: ctx.secrets.apiKey(app),
    useSsl: false,
    baseUrl: at.urlBase,
    activeProfileId: to.prof.id,
    activeProfileName: to.prof.name,
    activeDirectory: to.dir,
    is4k: false,
    isDefault,
    externalUrl: "",
    syncEnabled: true,
    preventSearch: false,
    tags: [],
    ...(app === "radarr"
      ? { minimumAvailability: "released" }
      : {
          activeAnimeProfileId: to.prof.id,
          activeAnimeProfileName: to.prof.name,
          activeAnimeDirectory: to.dir,
          seriesType: "standard",
          animeSeriesType: "anime",
          enableSeasonFolders: true,
        }),
  };
}

const sameServer = (cur: ArrServer, body: Record<string, unknown>) =>
  cur.hostname === body.hostname &&
  cur.port === body.port &&
  cur.apiKey === body.apiKey &&
  cur.activeProfileId === body.activeProfileId &&
  cur.activeDirectory === body.activeDirectory;

/**
 * Loge's entry among the servers of its own Seerr: the one for the Radarr/Sonarr Loge uses, by host and key, wherever it
 * stands in the list. Every other entry is the user's. A 4K entry for the same Radarr is theirs too, unless it has Loge's
 * name. Without a match an entry of Loge's name whose key or host has changed since is brought up to date, so that no
 * dead one stays behind: `app` as a host is Loge's own container, `before` the host Loge wrote last.
 */
function ownEntry(
  have: ArrServer[],
  app: "radarr" | "sonarr",
  host: string,
  key: string,
  before?: string,
): ArrServer | undefined {
  const exact = have.filter((x) => x.hostname === host && x.apiKey === key);
  const named = (x: ArrServer) => x.name === TITLE[app];
  return (
    exact.find((x) => named(x) && !x.is4k) ??
    exact.find((x) => !x.is4k) ??
    exact.find(named) ??
    have.find((x) => named(x) && !x.is4k && (x.apiKey === key || x.hostname === app || x.hostname === before))
  );
}

async function arrServers(ctx: Ctx, c: ReturnType<typeof client>): Promise<string[]> {
  const out: string[] = [];
  const apps = arrApps(ctx.config.content);
  for (const [app, defaultPort] of APPS) {
    const at = peer(ctx, app, defaultPort);
    if (!apps.includes(app)) {
      // the content no longer needs this app: Seerr must not send requests to a stopped container
      for (const old of (await c.get<ArrServer[]>(`/settings/${app}`)).filter((x) => x.hostname === at.host)) {
        await c.del(`/settings/${app}/${old.id}`);
        out.push(`removed ${TITLE[app]}`);
      }
      continue;
    }
    const to = await target(ctx, app);
    const have = await c.get<ArrServer[]>(`/settings/${app}`);
    const hostKey = `seerr.${app}Host`;
    const cur = ownEntry(have, app, at.host, ctx.secrets.apiKey(app), ctx.store.get<string>(hostKey));
    // Without a default Seerr accepts requests and sends them nowhere. A default the user chose stays: saving Loge's
    // entry as one would take the flag from it.
    const isDefault = !have.some((x) => x !== cur && x.isDefault && !x.is4k);
    const body = serverBody(ctx, app, TITLE[app], at, to, isDefault);
    const same =
      cur && sameServer(cur, body) && (cur.baseUrl ?? "") === at.urlBase && cur.isDefault === isDefault && !cur.is4k;
    if (!same) {
      if (cur) await c.put(`/settings/${app}/${cur.id}`, body);
      else await c.post(`/settings/${app}`, body);
    }
    if (ctx.store.get<string>(hostKey) !== at.host) ctx.store.set(hostKey, at.host);
    if (same) continue;
    out.push(`${body.name} (${to.prof.name})`);
  }
  return out;
}

async function firstRootFolder(ctx: Ctx, app: "radarr" | "sonarr"): Promise<string> {
  const dirs = await arrClient(ctx, app).get<{ path: string }[]>("/rootfolder");
  const d = dirs[0]?.path.replace(/\/+$/, "");
  if (!d) throw new Error(`your ${TITLE[app]} has no root folder yet (Settings → Media Management)`);
  return d;
}

// ------------------------------------------------------------------ the user's own Seerr (adopted)

/** The name of the server entries Loge adds to a Seerr that is not its own; only these are ever changed or removed. */
export const logeServer = (app: "radarr" | "sonarr") => `${TITLE[app]} (Loge)`;

/**
 * The only step on an adopted Seerr. It must be set up and belong to the Jellyfin Loge uses. Then, per *arr app the
 * content needs: if one of its servers already is the Radarr/Sonarr Loge uses (same API key), nothing; otherwise Loge
 * adds one named "Radarr (Loge)", as the default only while no entry of the user's is the default (Seerr would take the
 * default away from the user's own entry otherwise). Owner, users, libraries, language, notifications and every other server stay.
 */
export async function adopted(ctx: Ctx): Promise<Outcome> {
  const S = ctx.url("seerr");
  const mine = endpoints(ctx.store).seerr?.name ?? "adopted";
  const c = client(ctx, ctx.secrets.get("seerr.apikey"));
  const pub = await json<{ initialized?: boolean; mediaServerType?: number }>(`${S}/api/v1/settings/public`);
  if (!pub.initialized)
    throw new Error(
      `your Seerr (${mine}) has not been set up yet: finish its setup in the browser, or let Loge run its own`,
    );
  if (pub.mediaServerType !== JELLYFIN)
    throw new Error(
      `your requests app (${mine}) is not connected to a Jellyfin (${pub.mediaServerType === undefined ? "Overseerr works with Plex only" : pub.mediaServerType === 1 ? "it uses Plex" : pub.mediaServerType === 3 ? "it uses Emby" : "no media server yet"}): let Loge run its own Seerr`,
    );
  const theirs = await c.get<{ serverId?: string; ip?: string; port?: number }>("/settings/jellyfin");
  const jf = await json<{ Id: string }>(`${ctx.url("jellyfin")}/System/Info/Public`);
  const guid = (x: string) => x.replace(/-/g, "").toLowerCase();
  if (theirs.serverId && guid(theirs.serverId) !== guid(jf.Id))
    throw new Error(
      `your Seerr (${mine}) belongs to another Jellyfin (${theirs.ip ?? "?"}:${theirs.port ?? "?"}) than the one Loge uses: adopt that Jellyfin, or let Loge run its own Seerr`,
    );

  const changes: string[] = [];
  const notes: string[] = [];
  const apps = ctx.config.plugins.includes("downloads") ? arrApps(ctx.config.content) : [];
  for (const [app, defaultPort] of APPS) {
    const have = await c.get<ArrServer[]>(`/settings/${app}`);
    const own = have.find((x) => x.name === logeServer(app));
    if (!apps.includes(app)) {
      // what Loge added itself goes when the content (or the mode) no longer needs it
      if (own) {
        await c.del(`/settings/${app}/${own.id}`);
        changes.push(`removed ${own.name}`);
      }
      continue;
    }
    const key = ctx.secrets.apiKey(app);
    const yours = have.find((x) => x !== own && x.apiKey === key);
    if (yours) {
      notes.push(`${TITLE[app]}: your server "${yours.name}"`);
      continue;
    }
    const other = have.find((x) => x !== own && x.isDefault && !x.is4k);
    const to = await target(ctx, app);
    // Loge's entry is the default exactly when none of the user's is: Seerr takes the default away from every other
    // entry of the kind when one is saved as the default
    const body = serverBody(ctx, app, logeServer(app), peerFrom(ctx, "seerr", app, defaultPort), to, !other);
    if (own && sameServer(own, body) && own.isDefault === !other) {
      notes.push(`${own.name}${other ? ` (not the default: requests go to "${other.name}")` : ""}`);
      continue;
    }
    if (own) await c.put(`/settings/${app}/${own.id}`, body);
    else await c.post(`/settings/${app}`, body);
    changes.push(
      `${own ? "updated" : "added"} ${body.name} (${to.prof.name}, ${to.dir})${other ? `, not as the default: requests still go to "${other.name}"` : ""}`,
    );
  }
  changes.push(...(await logeLibraries(ctx, c)));
  return changes.length
    ? done(changes.join(", "))
    : ok(`your own Seerr, on the same Jellyfin${notes.length ? `; ${notes.join(", ")}` : ""}`);
}

/**
 * With the user's Jellyfin and Seerr but Loge's own downloads, Loge adds the libraries "Movies (Loge)" and "Shows
 * (Loge)" to their Jellyfin (src/wire/jellyfin.ts `libraries`). Their Seerr only counts a title as available when its
 * library is switched on there, so Loge switches these two on (2026-11-15). Only these, only on; every other
 * library stays as the user has it, and one they switch off again is switched on at the next Apply.
 */
async function logeLibraries(ctx: Ctx, c: ReturnType<typeof client>): Promise<string[]> {
  if (!ctx.config.plugins.includes("downloads") || downloadsAdopted(ctx.config)) return [];
  const st = storageLayout(ctx.config);
  const paths = [jellyfinPath(ctx, st.movies), jellyfinPath(ctx, st.tv)].filter((p): p is string => !!p);
  // their Jellyfin does not mount Loge's media folder: the libraries step has said so, there is nothing to switch on
  if (!paths.length) return [];
  const mine = new Set(
    (await virtualFolders(ctx)).filter((f) => f.Locations.some((l) => paths.includes(l))).map((f) => f.ItemId),
  );
  if (!mine.size) return [];
  const libs = await c
    .post<{ id: string; name: string; enabled: boolean }[]>("/settings/jellyfin/library/sync")
    .catch((e: unknown) => {
      if (e instanceof HttpError && e.status === 404 && /NO_LIBRARIES/.test(e.body)) return [];
      throw e;
    });
  const off = libs.filter((l) => mine.has(l.id) && !l.enabled);
  for (const l of off) await c.put(`/settings/jellyfin/library/${l.id}`, { enabled: true });
  return off.length ? [`switched on ${off.map((l) => `"${l.name}"`).join(" and ")} in your Seerr's libraries`] : [];
}
