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
  /** what a user has on it beyond `favourite` (which is ada's) */
  data?: Record<string, Record<string, unknown>>;
  /** the users who may not see it: Jellyfin answers 404 to everything about it */
  hidden?: string[];
}

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

interface Opts {
  users?: { Id: string; Name: string }[];
  /** answers with this status to a request that would change what a user has */
  failWrites?: number;
  /** answers 404 to every question about what a user has */
  noUserData?: boolean;
}

async function stack(films: Film[], opts: Opts = {}) {
  const users = opts.users ?? [{ Id: USER, Name: "ada" }];
  const written: { film: string; user: string; data: Record<string, unknown> }[] = [];
  const added: Record<string, unknown>[] = [];
  const deleted: string[] = [];
  const view = (f: Film) => ({
    Id: f.Id,
    Name: f.Name,
    ProductionYear: f.ProductionYear,
    Path: f.Path,
    ProviderIds: { Tmdb: String(f.tmdb) },
  });
  const dataOf = (f: Film, user: string) => ({
    IsFavorite: user === USER && !!f.favourite,
    Played: false,
    PlaybackPositionTicks: 0,
    ...f.data?.[user],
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
      if (path === "/Users") return send(users);
      if (path === "/Items") return send({ Items: films.map(view) }); // no user: everything
      const list = path.match(/^\/Users\/(\w+)\/Items$/)?.[1];
      if (list) {
        const favs = url.searchParams.get("Filters") === "IsFavorite";
        const seen = films.filter((f) => !f.hidden?.includes(list));
        return send({ Items: seen.filter((f) => !favs || dataOf(f, list).IsFavorite).map(view) });
      }
      const one = path.match(/^\/UserItems\/(\w+)\/UserData$/)?.[1];
      if (one) {
        const user = url.searchParams.get("userId") ?? "";
        const f = films.find((x) => x.Id === one);
        if (!f || opts.noUserData || f.hidden?.includes(user)) return send({}, 404);
        if (req.method === "POST") {
          if (opts.failWrites) return send({}, opts.failWrites);
          const data = JSON.parse(raw);
          written.push({ film: one[0] as string, user, data });
          f.data = { ...f.data, [user]: { ...f.data?.[user], ...data } };
          if (user === USER && data.IsFavorite) f.favourite = true;
        }
        return send(dataOf(f, user));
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
  return { ctx, added, deleted, films, written };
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

describe("merging with several Jellyfin users (#40)", () => {
  const KID = "b".repeat(32);
  const ada = { Id: USER, Name: "ada" };
  const kid = { Id: KID, Name: "ben" };
  const file = (more: Partial<Film> = {}): Film => ({ ...film("3", "/media/movies/x/film.mkv"), ...more });
  const stream = (more: Partial<Film> = {}): Film => ({ ...film("4", "gelato://movie/4242"), ...more });
  const other = (): Film => ({ ...film("5", "gelato://movie/77", true), Name: "Second Film", tmdb: 77 });

  it.each([
    ["last", [ada, kid]],
    ["first", [kid, ada]],
  ])("merges although a user sees neither entry, and goes on to Radarr (that user %s)", async (_where, users) => {
    const s = await stack([file({ hidden: [KID] }), stream({ hidden: [KID], favourite: true }), other()], { users });
    expect(await sync(s.ctx)).toEqual({
      status: "done",
      detail: "merged The Lighthouse Keeper (2019), added Second Film (2019) (1 already on disk)",
    });
    expect(s.deleted).toEqual(["4".repeat(32)]);
    expect(s.written).toEqual([{ film: "3", user: USER, data: { IsFavorite: true } }]);
    expect(s.added).toMatchObject([{ tmdbId: 77 }]);
  });

  it("carries played and the resume position over, for each user their own", async () => {
    const date = "2026-01-02T03:04:05.0000000Z";
    const s = await stack(
      [
        file(),
        stream({ data: { [USER]: { PlaybackPositionTicks: 900, LastPlayedDate: date }, [KID]: { Played: true } } }),
      ],
      { users: [ada, kid] },
    );
    await sync(s.ctx);
    expect(s.written).toEqual([
      { film: "3", user: USER, data: { PlaybackPositionTicks: 900, LastPlayedDate: date } },
      { film: "3", user: KID, data: { Played: true } },
    ]);
    expect(s.deleted).toHaveLength(1);
  });

  it("keeps a resume position the file has already, and writes nothing without need", async () => {
    const s = await stack([
      file({ favourite: true, data: { [USER]: { PlaybackPositionTicks: 500 } } }),
      stream({ favourite: true, data: { [USER]: { PlaybackPositionTicks: 900, LastPlayedDate: "2026-01-02" } } }),
    ]);
    await sync(s.ctx);
    expect(s.written).toEqual([]);
    expect(s.deleted).toHaveLength(1);
    expect(s.films[0]?.data?.[USER]?.PlaybackPositionTicks).toBe(500);
  });

  it("does not delete a stream entry whose file one of its users cannot see, and goes on", async () => {
    const s = await stack([file({ hidden: [KID] }), stream({ favourite: true }), other()], { users: [ada, kid] });
    const kept = "kept the stream entry of The Lighthouse Keeper (2019): a Jellyfin user may see it, but not the file";
    expect(await sync(s.ctx)).toEqual({
      status: "done",
      detail: `added Second Film (2019) (1 already on disk); ${kept}`,
    });
    expect(s.deleted).toEqual([]);
    expect(s.written).toEqual([]); // nor half a merge
  });

  it("names three of the films it kept at most", async () => {
    const films = [1, 2, 3, 4, 5].flatMap((n): Film[] => [
      { ...file({ hidden: [KID] }), Id: `a${n}`, tmdb: n },
      { ...stream(), Id: `b${n}`, Name: `Film ${n}`, tmdb: n },
    ]);
    const s = await stack(films, { users: [ada, kid] });
    expect((await sync(s.ctx)).detail).toContain(
      "; kept the stream entry of Film 1 (2019), Film 2 (2019), Film 3 (2019) and 2 more: a Jellyfin user",
    );
    expect(s.deleted).toEqual([]);
  });

  it("takes the file each user can see when there are two", async () => {
    const second: Film = { ...film("6", "/media/kids/x/film.mkv"), hidden: [USER] };
    const s = await stack(
      [file({ hidden: [KID] }), second, stream({ data: { [KID]: { Played: true } }, favourite: true })],
      {
        users: [ada, kid],
      },
    );
    await sync(s.ctx);
    expect(s.written.map((w) => [w.film, w.user])).toEqual([
      ["3", USER],
      ["6", KID],
    ]);
    expect(s.deleted).toHaveLength(1);
  });

  it("deletes nothing when no user sees the stream entry, or there is no user", async () => {
    const a = await stack([file(), stream({ favourite: true })], { noUserData: true });
    expect((await sync(a.ctx)).detail).toContain("no Jellyfin user sees it");
    const b = await stack([file(), stream()], { users: [] });
    await sync(b.ctx);
    expect([...a.deleted, ...b.deleted]).toEqual([]);
  });

  it.each([500, 404, 403])("fails and deletes nothing when carrying over is answered with %s", async (failWrites) => {
    const s = await stack([file(), stream({ favourite: true })], { failWrites });
    await expect(sync(s.ctx)).rejects.toThrow(String(failWrites));
    expect(s.deleted).toEqual([]);
  });
});
