// Prowlarr, Sonarr, Radarr: login, FlareSolverr proxy, apps, indexers, download client, root folders, naming.

import { createHash } from "node:crypto";
import { jellyfinPath, peer } from "../adopt.ts";
import { downloadClient, storageLayout } from "../config.ts";
import { type Ctx, done, type Outcome, ok } from "../ctx.ts";
import { sessionGated } from "../front.ts";
import { json } from "../http.ts";
import { arrApps, DOWNLOAD_CATEGORY } from "../plugins/meta.ts";

type Arr = "prowlarr" | "sonarr" | "radarr";

interface Field {
  name: string;
  value?: unknown;
}

export interface Resource {
  id?: number;
  name: string;
  implementation: string;
  configContract?: string;
  fields: Field[];
  tags?: number[];
  [k: string]: unknown;
}

const API: Record<Arr, string> = { prowlarr: "/api/v1", sonarr: "/api/v3", radarr: "/api/v3" };

function client(ctx: Ctx, app: Arr) {
  const base = ctx.url(app) + API[app];
  const headers = { "X-Api-Key": ctx.secrets.apiKey(app) };
  return {
    get: <T>(path: string) => json<T>(base + path, { headers }),
    post: <T>(path: string, body: unknown, timeoutMs?: number) => json<T>(base + path, { headers, body, timeoutMs }),
    put: <T>(path: string, body: unknown) => json<T>(base + path, { method: "PUT", headers, body }),
    del: (path: string) => json(base + path, { method: "DELETE", headers }),
  };
}

const field = (r: Resource, name: string) => r.fields.find((f) => f.name === name)?.value;

/** Fill a schema template (from GET <kind>/schema) with field values. */
function fromSchema(
  schema: Resource[],
  implementation: string,
  name: string,
  values: Record<string, unknown>,
): Resource {
  const t = schema.find((s) => s.implementation === implementation);
  if (!t) throw new Error(`no ${implementation} in schema`);
  const r: Resource = structuredClone(t);
  r.name = name;
  for (const [k, v] of Object.entries(values)) {
    const f = r.fields.find((x) => x.name === k);
    if (f) f.value = v;
    else r.fields.push({ name: k, value: v });
  }
  return r;
}

/**
 * Forms login with the admin account; the password cannot be read back, so its hash is kept in state. The login is on
 * behind Loge's Caddy too: the Loge session is checked in front, and the panel signs the browser in (src/panel/sso.ts).
 */
export async function login(ctx: Ctx, app: Arr): Promise<Outcome> {
  const c = client(ctx, app);
  const host = await c.get<Record<string, unknown>>("/config/host");
  const how = sessionGated(ctx.config, app) ? "; the panel signs you in" : "";
  const pw = ctx.secrets.servicePassword();
  const pwHash = createHash("sha256").update(`${app}:${pw}`).digest("hex");
  const stateKey = `${app}.login`;
  if (
    host.authenticationMethod === "forms" &&
    host.username === ctx.config.admin.user &&
    ctx.store.get<string>(stateKey) === pwHash
  ) {
    return ok(`forms login ${ctx.config.admin.user}${how}`);
  }
  await c.put("/config/host", {
    ...host,
    authenticationMethod: "forms",
    authenticationRequired: "enabled",
    username: ctx.config.admin.user,
    password: pw,
    passwordConfirmation: pw,
  });
  ctx.store.set(stateKey, pwHash);
  return done(`forms login ${ctx.config.admin.user}${how}`);
}

export async function tagId(ctx: Ctx, app: Arr, label: string): Promise<number> {
  const c = client(ctx, app);
  const tags = await c.get<{ id: number; label: string }[]>("/tag");
  const t = tags.find((x) => x.label === label);
  if (t) return t.id;
  return (await c.post<{ id: number }>("/tag", { label })).id;
}

export async function flaresolverr(ctx: Ctx): Promise<Outcome> {
  const c = client(ctx, "prowlarr");
  const have = await c.get<Resource[]>("/indexerProxy");
  const url = "http://flaresolverr:8191/";
  const cur = have.find((p) => p.implementation === "FlareSolverr");
  const tag = await tagId(ctx, "prowlarr", "flaresolverr");
  if (cur && field(cur, "host") === url && cur.tags?.includes(tag)) return ok("proxy for tag flaresolverr");
  const schema = await c.get<Resource[]>("/indexerProxy/schema");
  const r = fromSchema(schema, "FlareSolverr", "FlareSolverr", { host: url, requestTimeout: 60 });
  r.tags = [tag];
  if (cur) await c.put(`/indexerProxy/${cur.id}`, { ...r, id: cur.id });
  else await c.post("/indexerProxy", r);
  return done("proxy for tag flaresolverr");
}

/** Prowlarr pushes its indexers to Sonarr and Radarr (full sync). */
export async function apps(ctx: Ctx): Promise<Outcome> {
  const c = client(ctx, "prowlarr");
  const have = await c.get<Resource[]>("/applications");
  let schema: Resource[] | undefined;
  const changed: string[] = [];
  const apps = arrApps(ctx.config.content);
  for (const [app, impl, port] of [
    ["sonarr", "Sonarr", 8989],
    ["radarr", "Radarr", 7878],
  ] as const) {
    if (!apps.includes(app)) {
      // the content no longer needs this app (its container is stopped): Prowlarr stops syncing to it
      const old = have.find((a) => a.implementation === impl && field(a, "baseUrl") === `http://${app}:${port}`);
      if (old) {
        await c.del(`/applications/${old.id}`);
        ctx.store.set(`prowlarr.app.${app}`, undefined);
        changed.push(`removed ${impl}`);
      }
      continue;
    }
    const want = {
      prowlarrUrl: "http://prowlarr:9696",
      baseUrl: `http://${app}:${port}`,
      apiKey: ctx.secrets.apiKey(app),
    };
    const cur = have.find((a) => a.implementation === impl);
    // API keys come back masked, so a hash of the one we set is kept in state.
    const keyHash = createHash("sha256").update(want.apiKey).digest("hex");
    if (
      cur &&
      ctx.store.get(`prowlarr.app.${app}`) === keyHash &&
      Object.entries(want).every(([k, v]) => k === "apiKey" || field(cur, k) === v)
    )
      continue;
    schema ??= await c.get<Resource[]>("/applications/schema");
    const r = fromSchema(schema, impl, impl, want);
    r.syncLevel = "fullSync";
    if (cur) await c.put(`/applications/${cur.id}`, { ...r, id: cur.id });
    else await c.post("/applications", r);
    ctx.store.set(`prowlarr.app.${app}`, keyHash);
    changed.push(impl);
  }
  return changed.length
    ? done(changed.join(", "))
    : ok(apps.map((a) => (a === "sonarr" ? "Sonarr" : "Radarr")).join(", "));
}

export async function rootFolder(ctx: Ctx, app: "sonarr" | "radarr"): Promise<Outcome> {
  const c = client(ctx, app);
  const st = storageLayout(ctx.config);
  const path = app === "sonarr" ? st.tv : st.movies;
  const have = await c.get<{ path: string }[]>("/rootfolder");
  if (have.some((r) => r.path.replace(/\/$/, "") === path)) return ok(path);
  await c.post("/rootfolder", { path });
  return done(path);
}

export async function downloadClientStep(ctx: Ctx, app: "sonarr" | "radarr"): Promise<Outcome> {
  const c = client(ctx, app);
  const kind = downloadClient(ctx.config);
  const host = kind;
  const port = kind === "rdtclient" ? 6500 : 8081;
  const catField = app === "sonarr" ? "tvCategory" : "movieCategory";
  const want: Record<string, unknown> = {
    host,
    port,
    username: ctx.config.admin.user,
    password: ctx.secrets.servicePassword(),
    [catField]: DOWNLOAD_CATEGORY[app],
  };
  const name = kind === "rdtclient" ? "rdt-client" : "qBittorrent";
  let have = await c.get<Resource[]>("/downloadclient");
  let removed = "";
  // Switching between rdt-client and qBittorrent (debrid added/removed): drop the one Loge set up before.
  const other = kind === "rdtclient" ? "qBittorrent" : "rdt-client";
  for (const o of have.filter(
    (d) => d.name === other && field(d, "host") === (kind === "rdtclient" ? "qbittorrent" : "rdtclient"),
  )) {
    await c.del(`/downloadclient/${o.id}`);
    have = have.filter((d) => d !== o);
    removed = ` (removed ${other})`;
  }
  const cur = have.find((d) => d.name === name);
  const pwHash = createHash("sha256").update(String(want.password)).digest("hex");
  const pwOk = ctx.store.get<string>(`${app}.dlclient`) === pwHash;
  if (cur && pwOk && Object.entries(want).every(([k, v]) => k === "password" || field(cur, k) === v))
    return removed ? done(`${name}${removed}`) : ok(name);
  const schema = await c.get<Resource[]>("/downloadclient/schema");
  const r = fromSchema(schema, "QBittorrent", name, want);
  r.enable = true;
  if (cur) await c.put(`/downloadclient/${cur.id}`, { ...r, id: cur.id });
  else await c.post("/downloadclient", r);
  ctx.store.set(`${app}.dlclient`, pwHash);
  return done(`${name} (${host}:${port})${removed}`);
}

/** Rename on import with the database id in folder and file names, so Jellyfin matches the right title. */
export async function naming(ctx: Ctx, app: "sonarr" | "radarr"): Promise<Outcome> {
  const c = client(ctx, app);
  const cur = await c.get<Record<string, unknown>>("/config/naming");
  const want: Record<string, unknown> =
    app === "radarr"
      ? {
          renameMovies: true,
          movieFolderFormat: "{Movie CleanTitle} ({Release Year}) [tmdbid-{TmdbId}]",
          standardMovieFormat: "{Movie CleanTitle} ({Release Year}) [tmdbid-{TmdbId}] - {Quality Full}",
        }
      : {
          renameEpisodes: true,
          seriesFolderFormat: "{Series TitleYear} [tvdbid-{TvdbId}]",
        };
  if (Object.entries(want).every(([k, v]) => cur[k] === v)) return ok("ids in names");
  await c.put("/config/naming", { ...cur, ...want });
  return done("ids in names");
}

/**
 * Sonarr/Radarr tell Jellyfin about every import, rename and delete. Needed on SMB/NFS, where Jellyfin's file watcher sees
 * nothing; harmless on local disks. An adopted Jellyfin may mount the library elsewhere and would not find a new title by
 * the path these two know: they send it the one it uses.
 */
export async function jellyfinNotify(ctx: Ctx, app: "sonarr" | "radarr", jellyfinKey: string): Promise<Outcome> {
  const c = client(ctx, app);
  const name = "Jellyfin (Loge)";
  const have = await c.get<Resource[]>("/notification");
  const cur = have.find((n) => n.name === name);
  const keyHash = createHash("sha256").update(jellyfinKey).digest("hex");
  const jf = peer(ctx, "jellyfin", 8096);
  const st = storageLayout(ctx.config);
  const ours = app === "radarr" ? st.movies : st.tv;
  // undefined: it does not see the folder at all, which the step "libraries" says
  const theirs = jellyfinPath(ctx, ours) ?? ours;
  const [mapFrom, mapTo] = theirs === ours ? ["", ""] : [ours, theirs];
  const what = `library updates${mapFrom ? ` (${mapFrom} is ${mapTo} in your Jellyfin)` : ""}`;
  if (
    cur &&
    field(cur, "host") === jf.host &&
    field(cur, "port") === jf.port &&
    (field(cur, "mapFrom") ?? "") === mapFrom &&
    (field(cur, "mapTo") ?? "") === mapTo &&
    ctx.store.get(`${app}.jfnotify`) === keyHash
  )
    return ok(what);
  const schema = await c.get<Resource[]>("/notification/schema");
  const r = fromSchema(schema, "MediaBrowser", name, {
    host: jf.host,
    port: jf.port,
    useSsl: false,
    apiKey: jellyfinKey,
    notify: false,
    updateLibrary: true,
    mapFrom,
    mapTo,
  });
  for (const k of Object.keys(r)) {
    const supported = r[`supports${k[0]?.toUpperCase()}${k.slice(1)}`];
    if (/^on[A-Z]/.test(k) && supported === true && !/Health|Test|ApplicationUpdate|Grab|ManualInteraction/.test(k))
      r[k] = true;
  }
  if (cur) await c.put(`/notification/${cur.id}`, { ...r, id: cur.id });
  else await c.post("/notification", r);
  ctx.store.set(`${app}.jfnotify`, keyHash);
  return done(what);
}

/** Quality profile ids by name, for Seerr. */
export async function profiles(ctx: Ctx, app: "sonarr" | "radarr"): Promise<{ id: number; name: string }[]> {
  return client(ctx, app).get("/qualityprofile");
}

export { client as arrClient };
