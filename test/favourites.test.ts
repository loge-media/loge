// "Keep favourites": what goes to Radarr and what is merged, against a small Jellyfin and Radarr on this machine.
// Invented titles only.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig, storageLayout } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { Store } from "../src/secrets.ts";
import { sync } from "../src/wire/favourites.ts";
import { qualityPreset } from "../src/wire/recyclarr.ts";

const config = parseConfig({
  version: 1,
  storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
  admin: { passwordFile: "/x" },
  mode: "hybrid",
  plugins: ["core", "requests", "downloads", "streaming", "favourites"],
});
const PROFILE = qualityPreset(config.presets.quality).radarr.name;
const USER = "a".repeat(32);

interface Film {
  Id: string;
  Name: string;
  ProductionYear: number;
  Path: string;
  tmdb: number;
  favourite?: boolean;
}

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function stack(films: Film[]) {
  const added: Record<string, unknown>[] = [];
  const deleted: string[] = [];
  const view = (f: Film) => ({
    Id: f.Id,
    Name: f.Name,
    ProductionYear: f.ProductionYear,
    Path: f.Path,
    ProviderIds: { Tmdb: String(f.tmdb) },
    UserData: { IsFavorite: !!f.favourite, Played: false },
  });
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => {
      raw += d;
    });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      const path = url.pathname;
      const send = (v?: unknown, code = 200) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(v === undefined ? "" : JSON.stringify(v));
      };
      // Radarr
      if (path === "/api/v3/movie" && req.method === "POST") {
        added.push(JSON.parse(raw));
        return send({ id: added.length });
      }
      if (path === "/api/v3/movie") return send([]);
      if (path === "/api/v3/qualityprofile") return send([{ id: 4, name: PROFILE }]);
      if (path === "/api/v3/tag") return req.method === "POST" ? send({ id: 7, label: "favorite" }) : send([]);
      if (path === "/api/v3/movie/lookup/tmdb")
        return send({ tmdbId: Number(url.searchParams.get("tmdbId")), title: "?" });
      // Jellyfin
      if (path === "/System/Info") return send({});
      if (path === "/Users") return send([{ Id: USER, Name: "ada" }]);
      if (path === `/Users/${USER}/Items`) {
        const favs = url.searchParams.get("Filters") === "IsFavorite";
        return send({ Items: films.filter((f) => !favs || f.favourite).map(view) });
      }
      const one = path.match(/^\/Users\/\w+\/Items\/(\w+)$/);
      if (one) {
        const f = films.find((x) => x.Id === one[1]);
        return f ? send(view(f)) : send({}, 404);
      }
      const fav = path.match(/^\/UserFavoriteItems\/(\w+)$/);
      if (fav) {
        const f = films.find((x) => x.Id === fav[1]);
        if (f) f.favourite = true;
        return send({});
      }
      const del = path.match(/^\/Items\/(\w+)$/);
      if (del && req.method === "DELETE") {
        deleted.push(del[1] as string);
        films.splice(
          films.findIndex((x) => x.Id === del[1]),
          1,
        );
        return send(undefined, 204);
      }
      send({ message: `no fake for ${req.method} ${path}` }, 404);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const store = new Store(mkdtempSync(join(tmpdir(), "loge-favs-")));
  store.setSecret("jellyfin.apikey", "jfkey");
  const ctx: Ctx = {
    config,
    docker: {} as Docker,
    store,
    secrets: new Secrets(store, config),
    url: () => base,
    container: () => undefined,
    log: () => {},
  };
  return { ctx, added, deleted, films };
}

const film = (Id: string, Path: string, favourite = false): Film => ({
  Id: Id.repeat(32),
  Name: "The Lighthouse Keeper",
  ProductionYear: 2019,
  Path,
  tmdb: 4242,
  favourite,
});

describe("keep favourites", () => {
  it("does not download a favourite again that is a file in Jellyfin", async () => {
    const s = await stack([film("1", "/media/movies/The Lighthouse Keeper (2019)/film.mkv", true)]);
    const r = await sync(s.ctx);
    expect(r).toEqual({ status: "ok", detail: "1 favourite film(s), all kept (1 already on disk)" });
    expect(s.added).toEqual([]);
  });

  it("adds a favourite that is only a stream entry to Radarr, with the preset's profile and the tag", async () => {
    const s = await stack([film("2", "gelato://movie/4242", true)]);
    const r = await sync(s.ctx);
    expect(r.status).toBe("done");
    expect(r.detail).toBe("added The Lighthouse Keeper (2019)");
    expect(s.added).toHaveLength(1);
    expect(s.added[0]).toMatchObject({
      tmdbId: 4242,
      qualityProfileId: 4,
      rootFolderPath: storageLayout(config).movies,
      tags: [7],
      addOptions: { searchForMovie: true },
    });
  });

  it("merges a stream entry into the file of the same film and does not add it to Radarr", async () => {
    const s = await stack([film("3", "/media/movies/x/film.mkv"), film("4", "gelato://movie/4242", true)]);
    const r = await sync(s.ctx);
    expect(r).toEqual({ status: "done", detail: "merged The Lighthouse Keeper (2019) (1 already on disk)" });
    expect(s.deleted).toEqual(["4".repeat(32)]);
    expect(s.films.map((f) => [f.Id, f.favourite])).toEqual([["3".repeat(32), true]]);
    expect(s.added).toEqual([]);
  });

  it.each(["film.strm", "film.STRM"])("adds a favourite that is only a %s to Radarr (#67)", async (file) => {
    const s = await stack([film("5", `/media/movies/The Lighthouse Keeper (2019)/${file}`, true)]);
    expect(await sync(s.ctx)).toEqual({ status: "done", detail: "added The Lighthouse Keeper (2019)" });
    expect(s.added).toHaveLength(1);
    expect(s.deleted).toEqual([]);
  });

  it("does not merge a stream entry into a .strm file, but into the real file next to it (#67)", async () => {
    const strm = film("6", "/media/movies/x/film.strm");
    const s = await stack([strm, film("7", "gelato://movie/4242", true)]);
    expect((await sync(s.ctx)).detail).toBe("added The Lighthouse Keeper (2019)");
    expect(s.deleted).toEqual([]);
    expect(strm.favourite).toBe(false);

    const t = await stack([strm, film("8", "/media/movies/y/film.mkv"), film("9", "gelato://movie/4242", true)]);
    expect((await sync(t.ctx)).detail).toBe("merged The Lighthouse Keeper (2019) (1 already on disk)");
    expect(t.films.map((f) => [f.Id[0], f.favourite])).toEqual([
      ["6", false],
      ["8", true],
    ]);
    expect(t.added).toEqual([]);
  });
});
