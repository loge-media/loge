// Decisions after the first real install (2026-11-15), the small ones: the subtitle mode of the Jellyfin user Loge
// creates, the warning for a media folder that is the top of a share with a library in it, and the UX5.1 follow-ups
// (Loge's libraries switched on in the user's Seerr, Loge's language profile for a Bazarr without one).
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Endpoint, releaseAdopted } from "../src/adopt.ts";
import { type Config, parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { Store } from "../src/secrets.ts";
import { checkStorage, sharedRootWarning, storageKey } from "../src/storage.ts";
import * as bazarr from "../src/wire/bazarr.ts";
import * as jf from "../src/wire/jellyfin.ts";
import * as seerr from "../src/wire/seerr.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "loge-followups-"));
const base = { version: 1, storage: { media: "/srv/media", downloads: "/srv/media/downloads" } };

/** A fake service: `handler` answers with (status, JSON) or nothing for 404. */
async function service(
  handler: (req: IncomingMessage, body: string) => [number, unknown?] | undefined,
): Promise<{ url: string; close: () => void }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => {
      body += d;
    });
    req.on("end", () => {
      const [status, data] = handler(req, body) ?? [404, { message: req.url }];
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(data === undefined ? "" : JSON.stringify(data));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() };
}

function context(config: Config, url: (svc: string) => string, eps: Endpoint[] = []): Ctx {
  const store = new Store(tmp());
  const secrets = new Secrets(store, config);
  store.set("adopt.resolved", Object.fromEntries(eps.map((e) => [e.service, e])));
  for (const k of ["jellyfin", "seerr", "bazarr", "radarr", "sonarr"]) secrets.set(`${k}.apikey`, `${k}key`);
  return { config, store, secrets, docker: {} as Docker, url, container: () => undefined, log: () => {} };
}

describe('subtitle mode "Only forced" for the Jellyfin user Loge creates', () => {
  const users = (mode?: string) => [
    { Id: "u1", Name: "admin", Configuration: { SubtitleMode: mode, PlayDefaultAudioTrack: true } },
    { Id: "u2", Name: "kid", Configuration: { SubtitleMode: "Default" } },
  ];

  it("is set once while the setting is still Jellyfin's default, and a choice made in Jellyfin is kept", async () => {
    let list = users("Default");
    const posts: string[] = [];
    const s = await service((req, body) => {
      const path = (req.url ?? "").split("?")[0];
      if (path === "/System/Info") return [200, {}];
      if (path === "/Users" && req.method === "GET") return [200, list];
      if (path === "/Users/Configuration" && req.method === "POST") {
        posts.push(req.url ?? "");
        const u = list.find((x) => req.url?.endsWith(`userId=${x.Id}`));
        if (u) u.Configuration = JSON.parse(body) as typeof u.Configuration;
        return [204];
      }
      return undefined;
    });
    try {
      const ctx = context(parseConfig(base), () => s.url);
      const first = await jf.subtitleMode(ctx);
      expect(first).toMatchObject({ status: "done", detail: expect.stringMatching(/^admin: only forced subtitles/) });
      expect(posts).toEqual(["/Users/Configuration?userId=u1"]);
      // the rest of the user's settings went back as they were; nobody else's account was touched
      expect(list[0]?.Configuration).toEqual({ SubtitleMode: "OnlyForced", PlayDefaultAudioTrack: true });
      expect(list[1]?.Configuration.SubtitleMode).toBe("Default");
      expect((await jf.subtitleMode(ctx)).status).toBe("ok");
      // changed back in Jellyfin later: Loge does not insist
      list = users("Default");
      expect((await jf.subtitleMode(ctx)).status).toBe("ok");
      expect(posts).toHaveLength(1);

      // an install where the user had already picked a mode: kept, and never asked again
      list = users("Always");
      const other = context(parseConfig(base), () => s.url);
      expect(await jf.subtitleMode(other)).toEqual({ status: "ok", detail: "kept as set in Jellyfin (Always)" });
      list = users("Default");
      expect((await jf.subtitleMode(other)).status).toBe("ok");
      expect(posts).toHaveLength(1);
    } finally {
      s.close();
    }
  });

  it("in an adopted Jellyfin touches only the account Loge added itself", async () => {
    const list = users("Default");
    let posts = 0;
    const s = await service((req) => {
      const path = (req.url ?? "").split("?")[0];
      if (path === "/System/Info") return [200, {}];
      if (path === "/Users") return [200, list];
      if (path === "/Users/Configuration") {
        posts++;
        return [204];
      }
      return undefined;
    });
    try {
      const cfg = parseConfig({
        ...base,
        plugins: ["core", "requests"],
        adopt: { jellyfin: { container: "media-box" } },
      });
      const ctx = context(cfg, () => s.url);
      // a user "admin" that was there before Loge: theirs
      expect((await jf.subtitleMode(ctx)).detail).toMatch(/is your own account/);
      expect(posts).toBe(0);
      // the one the "user for Loge" step made (its id is in state)
      ctx.store.set("jellyfin.logeUser", "u1");
      expect((await jf.subtitleMode(ctx)).status).toBe("done");
      expect(posts).toBe(1);
    } finally {
      s.close();
    }
  });
});

describe("the top of a share that already holds Movies or TV", () => {
  const nas = (media: string, downloads = "/downloads") =>
    parseConfig({
      version: 1,
      storage: { nas: { type: "smb", server: "nas", share: "Media", user: "u" }, media, downloads },
    });
  /** A Docker whose helper runs "see" `found` when asked which library folders have files. */
  function docker(found: string[]) {
    const scripts: string[] = [];
    const d = {
      hasImage: async () => true,
      ensureVolume: async () => "exists",
      runOnce: async (_img: string, cmd: string[]) => {
        scripts.push(cmd[2] ?? "");
        return { code: 0, output: cmd[2]?.startsWith("for d in ") ? `${found.join("\n")}\n` : "" };
      },
    };
    return { docker: d as unknown as Docker, scripts };
  }

  it("is found before Loge creates its own folders, and only at the top of a share", async () => {
    const top = docker(["/media/Movies", "/media/TV"]);
    const r = await checkStorage(top.docker, nas("/"));
    expect(r.ok).toBe(true);
    expect(r.existing).toEqual(["Movies", "TV"]);
    // looked at first, then created: an empty folder Loge made itself is not "a library that was there"
    expect(top.scripts[0]).not.toMatch(/mkdir/);
    expect(top.scripts[1]).toMatch(/^for d in '\/media\/Movies' '\/media\/TV'; do \[ -d "\$d" \] && \[ -n "\$\(ls -A/);
    expect(top.scripts[2]).toMatch(/mkdir -p/);
    // a folder of Loge's own on the share: nothing to look for
    const sub = docker(["/media/Movies"]);
    const own = await checkStorage(sub.docker, nas("/loge", "/loge/downloads"));
    expect(own.existing).toBeUndefined();
    expect(sub.scripts.some((x) => x.startsWith("for d in "))).toBe(false);
    // empty or missing library folders: no finding
    expect((await checkStorage(docker([]).docker, nas("/"))).existing).toBeUndefined();
  });

  it("warns in words until Loge has run on that storage", () => {
    const c = nas("/");
    const w = sharedRootWarning(c, { existing: ["Movies", "TV"] }, undefined);
    expect(w).toMatch(
      /^The media folder is the top of the share Media, which already has Movies and TV with files in them\./,
    );
    expect(w).toContain("give Loge a folder of its own on the share instead, for example /loge");
    expect(sharedRootWarning(c, { existing: ["TV"] }, undefined)).toContain(
      "already has TV with files in it. Loge will use that folder",
    );
    // after the first run what is in there is also Loge's: said once, not on every Apply
    expect(sharedRootWarning(c, { existing: ["Movies"] }, storageKey(c))).toBeUndefined();
    // another share has its own answer
    expect(sharedRootWarning(c, { existing: ["Movies"] }, "loge-nas-media-00000000")).toBeDefined();
    expect(sharedRootWarning(c, {}, undefined)).toBeUndefined();
    expect(sharedRootWarning(parseConfig(base), { existing: ["Movies"] }, undefined)).toBeUndefined();
    const nfs = parseConfig({
      version: 1,
      storage: { nas: { type: "nfs", server: "nas", export: "/volume1/media" }, media: "/", downloads: "/downloads" },
    });
    expect(sharedRootWarning(nfs, { existing: ["Movies"] }, undefined)).toContain(
      "the top of the export /volume1/media",
    );
  });
});

describe("a service that is no longer adopted", () => {
  it("is let go of before Loge creates its own: key forgotten, off the loge network, nothing else", async () => {
    const dir = tmp();
    const store = new Store(dir);
    const cfg = parseConfig({
      ...base,
      mode: "download",
      plugins: ["core", "downloads", "requests"],
      adopt: { jellyfin: { container: "media-box" }, seerr: { container: "wishes" } },
    });
    const secrets = new Secrets(store, cfg);
    for (const id of ["jellyfin", "seerr", "radarr", "sonarr"]) secrets.set(`${id}.apikey`, `their-${id}-key`);
    const e = (service: Endpoint["service"], name: string): Endpoint => ({
      service,
      container: `${name}-id`,
      name,
      image: service,
      host: service,
      port: 1,
      urlBase: "",
      hostUrl: "",
      onNetwork: true,
      mounts: [],
    });
    store.set("adopt.resolved", {
      jellyfin: e("jellyfin", "media-box"),
      seerr: e("seerr", "wishes"),
      radarr: e("radarr", "films"),
      sonarr: e("sonarr", "tv-thing"),
    });
    const calls: string[] = [];
    const docker = {
      // tv-thing answers to "sonarr" on the loge network (Loge connected it); films was reached through its port
      inspect: async (id: string) => ({
        NetworkSettings: {
          Networks: id === "tv-thing-id" ? { loge: { Aliases: ["sonarr", "tv-thing"] } } : { homelab: {} },
        },
      }),
      call: async (method: string, path: string, body: unknown) =>
        void calls.push(`${method} ${path} ${JSON.stringify(body)}`),
    } as unknown as Docker;
    const r = await releaseAdopted(docker, store, cfg);
    expect(r.map((x) => `${x.service}: ${x.detail}`)).toEqual([
      "radarr: films is no longer adopted: its API key forgotten",
      'sonarr: tv-thing is no longer adopted: its API key forgotten; taken off the loge network, where it answered to "sonarr"',
    ]);
    expect(calls).toEqual(['POST /networks/loge/disconnect {"Container":"tv-thing-id"}']);
    // Loge's own Radarr gets a key of its own, not theirs; what is still adopted keeps everything
    expect(secrets.has("radarr.apikey")).toBe(false);
    expect(secrets.apiKey("radarr")).not.toBe("their-radarr-key");
    expect(secrets.get("seerr.apikey")).toBe("their-seerr-key");
    expect(Object.keys(store.get<object>("adopt.resolved") ?? {})).toEqual(["jellyfin", "seerr"]);
    // nothing to do the next time
    expect(await releaseAdopted(docker, store, cfg)).toEqual([]);
    expect(calls).toHaveLength(1);
  });
});

describe("UX5.1 follow-ups", () => {
  const ep = (service: Endpoint["service"], o: Partial<Endpoint> = {}): Endpoint => ({
    service,
    container: `${service}-id`,
    name: service,
    image: service,
    host: service,
    port: 1,
    urlBase: "",
    hostUrl: "",
    onNetwork: true,
    mounts: [],
    ...o,
  });

  it('switches "Movies (Loge)" and "Shows (Loge)" on in the user\'s Seerr, and nothing else', async () => {
    const libs = [
      { id: "lib-own", name: "Films", enabled: true },
      { id: "lib-off", name: "Home videos", enabled: false },
      { id: "lib-m", name: "Movies (Loge)", enabled: false },
      { id: "lib-s", name: "Shows (Loge)", enabled: false },
    ];
    const servers: Record<string, unknown[]> = { radarr: [], sonarr: [] };
    const writes: string[] = [];
    const s = await service((req, body) => {
      const [, svc = "", ...rest] = (req.url ?? "").split("?")[0]?.split("/") ?? [];
      const path = `/${rest.join("/")}`;
      if (req.method !== "GET" && !path.endsWith("/library/sync")) writes.push(`${req.method} /${svc}${path}`);
      if (svc === "jellyfin") {
        if (path === "/System/Info" || path === "/System/Info/Public") return [200, { Id: "jf-1" }];
        if (path === "/Library/VirtualFolders")
          return [
            200,
            [
              { Name: "Films", Locations: ["/data/films"], ItemId: "lib-own" },
              { Name: "Movies (Loge)", Locations: ["/loge/Movies"], ItemId: "lib-m" },
              { Name: "Shows (Loge)", Locations: ["/loge/TV"], ItemId: "lib-s" },
            ],
          ];
      }
      if (svc === "seerr") {
        if (path === "/api/v1/settings/public") return [200, { initialized: true, mediaServerType: 2 }];
        if (path === "/api/v1/settings/jellyfin") return [200, { serverId: "jf-1" }];
        if (path === "/api/v1/settings/jellyfin/library/sync") return [200, libs];
        const lib = /^\/api\/v1\/settings\/jellyfin\/library\/([\w-]+)$/.exec(path);
        if (lib && req.method === "PUT") {
          const l = libs.find((x) => x.id === lib[1]);
          if (l) l.enabled = (JSON.parse(body) as { enabled: boolean }).enabled;
          return [200, l];
        }
        const m = /^\/api\/v1\/settings\/(radarr|sonarr)$/.exec(path);
        if (m && req.method === "GET") return [200, servers[m[1] ?? ""]];
        if (m) {
          servers[m[1] ?? ""]?.push({ id: 0, ...(JSON.parse(body) as object) });
          return [200, {}];
        }
      }
      if (svc === "radarr" || svc === "sonarr") {
        if (path === "/api/v3/qualityprofile") return [200, [{ id: 4, name: "Mine" }]];
      }
      return undefined;
    });
    try {
      // the user's Jellyfin (it mounts Loge's media folder at /loge) and Seerr, Loge's own Sonarr and Radarr
      const cfg = parseConfig({
        ...base,
        mode: "download",
        plugins: ["core", "downloads", "requests"],
        adopt: { jellyfin: { container: "media-box" }, seerr: { container: "wishes" } },
      });
      const mounts = [{ Type: "bind", Source: "/srv/media", Destination: "/loge" }] as Endpoint["mounts"];
      const ctx = context(cfg, (svc) => `${s.url}/${svc}`, [ep("jellyfin", { mounts }), ep("seerr")]);
      const first = await seerr.adopted(ctx);
      expect(first.status).toBe("done");
      expect(first.detail).toContain('switched on "Movies (Loge)" and "Shows (Loge)" in your Seerr\'s libraries');
      expect(libs.map((l) => [l.name, l.enabled])).toEqual([
        ["Films", true],
        // a library the user keeps switched off stays off
        ["Home videos", false],
        ["Movies (Loge)", true],
        ["Shows (Loge)", true],
      ]);
      expect(writes.filter((w) => w.includes("/library/"))).toEqual([
        "PUT /seerr/api/v1/settings/jellyfin/library/lib-m",
        "PUT /seerr/api/v1/settings/jellyfin/library/lib-s",
      ]);
      writes.length = 0;
      // the server entries exist now as the fake stored them; whatever the step does next, no library is written again
      await seerr.adopted(ctx);
      expect(writes.filter((w) => w.includes("/library/"))).toEqual([]);
    } finally {
      s.close();
    }
  });

  it("gives a Bazarr without any language profile Loge's, only when asked to", async () => {
    let profiles: unknown[] = [];
    const settings: Record<string, Record<string, unknown>> = {
      general: { use_sonarr: true, use_radarr: true },
      sonarr: { apikey: "sonarrkey" },
      radarr: { apikey: "radarrkey" },
    };
    const forms: [string, string][][] = [];
    const s = await service((req, body) => {
      const path = (req.url ?? "").split("?")[0];
      if (path === "/api/system/settings" && req.method === "GET") return [200, settings];
      if (path === "/api/system/languages/profiles") return [200, profiles];
      if (path === "/api/system/languages") return [200, [{ code2: "fr", enabled: false }]];
      if (path === "/api/system/settings") {
        const f = [...new URLSearchParams(body)];
        forms.push(f);
        const p = f.find(([k]) => k === "languages-profiles")?.[1];
        if (p) profiles = JSON.parse(p) as unknown[];
        return [204];
      }
      return undefined;
    });
    const all = { jellyfin: { container: "jf" }, sonarr: { container: "tv" }, radarr: { container: "films" } };
    const cfg = (bz: Record<string, unknown>) =>
      parseConfig({
        ...base,
        mode: "download",
        plugins: ["core", "downloads", "subtitles"],
        presets: { language: { prefer: ["original", "en", "de"] } },
        adopt: { ...all, bazarr: { container: "subs", ...bz } },
      });
    try {
      // not asked: a hint that names the switch, and no write
      const hint = await bazarr.adopted(context(cfg({}), () => s.url, [ep("bazarr")]));
      expect(hint.status).toBe("ok");
      expect(hint.detail).toContain('tick "Add Loge\'s language profile" under Existing stack');
      expect(forms).toEqual([]);
      // asked: Loge's profile, enabled languages and the default for new series and films
      const ctx = context(cfg({ languageProfile: true }), () => s.url, [ep("bazarr")]);
      const done = await bazarr.adopted(ctx);
      expect(done.status).toBe("done");
      expect(done.detail).toContain(
        'added the language profile "Loge" (en, de) as the default for new series and films',
      );
      expect(forms).toHaveLength(1);
      const f = forms[0] ?? [];
      expect(f.filter(([k]) => k === "languages-enabled").map(([, v]) => v)).toEqual(["en", "de"]);
      expect(Object.fromEntries(f)).toMatchObject({
        "settings-general-serie_default_enabled": "true",
        "settings-general-serie_default_profile": "1",
        "settings-general-movie_default_enabled": "true",
        "settings-general-movie_default_profile": "1",
      });
      expect(profiles).toEqual([expect.objectContaining({ name: "Loge", profileId: 1 })]);
      // nothing about login, providers or the connections it already had
      expect(f.some(([k]) => /auth|sonarr-|radarr-/.test(k))).toBe(false);
      // the second run: it has a profile now, nothing to do
      expect((await bazarr.adopted(ctx)).status).toBe("ok");
      expect(forms).toHaveLength(1);
      // a Bazarr that has a profile of its own is never given another, asked or not
      profiles = [{ profileId: 7, name: "Mine", items: [] }];
      expect((await bazarr.adopted(ctx)).status).toBe("ok");
      expect(profiles).toEqual([{ profileId: 7, name: "Mine", items: [] }]);
      expect(forms).toHaveLength(1);
    } finally {
      s.close();
    }
  });
});
