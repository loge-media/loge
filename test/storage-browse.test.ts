// Folders on this host: the folder picker's helper sees the host's / read-only, with a mount Docker accepts whether /
// is a shared mount (most Linux hosts) or a private one (Synology DSM); a folder that is not there is named in words.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import type { Docker } from "../src/docker.ts";
import {
  browse,
  checkStorage,
  looseWarning,
  missingFolder,
  SUGGEST_SCRIPT,
  suggestFolder,
  suggestMedia,
} from "../src/storage.ts";

describe("browsing a folder on this host", () => {
  it("mounts / read-only without asking for a propagation mode", async () => {
    const runs: { cmd: string[]; mounts: string[] }[] = [];
    const docker = {
      hasImage: async () => true,
      runOnce: async (_image: string, cmd: string[], mounts: string[]) => {
        runs.push({ cmd, mounts });
        return { code: 0, output: "1026 100 777\n1.2T\nMovies\nShows\n" };
      },
    } as unknown as Docker;
    const l = await browse(docker, "volume1/Media/");
    expect(l).toMatchObject({ path: "/volume1/Media", exists: true, dirs: ["Movies", "Shows"] });
    expect(runs).toHaveLength(1);
    // rslave fails on a private / ("is not a shared or slave mount"), rprivate is refused for a source that holds
    // Docker's data folder; with none, Docker picks what works
    expect(runs[0]?.mounts).toEqual(["/:/host:ro"]);
    expect(runs[0]?.cmd.at(-1)).toBe("/host/volume1/Media");
  });
});

describe("films somebody already has", () => {
  const config = (storage: object, content = ["movies", "series"]) =>
    parseConfig({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/downloads", ...storage },
      content,
      plugins: ["core", "downloads"],
    });
  /** `found`: what the search prints */
  const test = async (c: ReturnType<typeof config>, found: string, loose = true) => {
    const searches: string[] = [];
    const docker = {
      hasImage: async () => true,
      listVolumes: async () => [],
      ensureVolume: async () => "created",
      runOnce: async (_i: string, cmd: string[]) => {
        const search = cmd[2]?.includes("timeout 10 find");
        if (search) searches.push(cmd[2] ?? "");
        return { code: 0, output: search ? found : "" };
      },
    } as unknown as Docker;
    return { r: await checkStorage(docker, c, undefined, { loose }), searches };
  };

  it("are named when they lie where Loge does not look", async () => {
    const c = config({});
    const { r, searches } = await test(c, "/media/An Invented Film.mkv\n");
    expect(r).toMatchObject({ ok: true, loose: "/srv/media/An Invented Film.mkv" });
    expect(looseWarning(c, r)).toBe(
      "Loge looks for films in /srv/media/Movies and series in /srv/media/TV only, and there are videos elsewhere in the media folder, for example /srv/media/An Invented Film.mkv. Move what Loge should show.",
    );
    // its own folders are left out, and what it downloads
    for (const own of ["/media/Movies", "/media/TV", "/media/downloads"])
      expect(searches[0]).toContain(`-path '${own}'`);
  });

  it("are no reason for a word when there are none, and an Apply does not look", async () => {
    const c = config({});
    expect(looseWarning(c, (await test(c, "")).r)).toBeUndefined();
    expect((await test(c, "/media/x.mkv", false)).searches).toEqual([]);
  });

  it("are looked for by kind: no word about series when only films are wanted", async () => {
    const c = config({}, ["movies"]);
    const said = looseWarning(c, (await test(c, "/media/Films/x.mkv")).r);
    expect(said).toContain("for films in /srv/media/Movies only");
    expect(said).not.toContain("TV");
  });

  // the search itself, where the tools are (CI and every Linux machine)
  it.skipIf(process.platform !== "linux")("finds a video three folders down, and passes over the rest", async () => {
    const script = (await test(config({}), "")).searches[0] as string;
    const at = mkdtempSync(join(tmpdir(), "loge-loose-"));
    const put = (...paths: string[]) => {
      for (const p of paths) {
        mkdirSync(join(at, dirname(p)), { recursive: true });
        writeFileSync(join(at, p), "");
      }
    };
    const find = () => execFileSync("sh", ["-c", script.replaceAll("/media", at)], { encoding: "utf8" }).trim();
    put("Movies/A (2020)/a.mkv", "TV/B/Season 01/b.mkv", "downloads/c.mkv", ".hidden/d.mkv", "@eaDir/e.mp4");
    put("#recycle/f.mkv", "notes.txt", "Pictures/g.jpg", "deep/1/2/3/h.mkv");
    expect(find()).toBe("");
    put("Films/It's an Invented Film (2020)/film.MKV");
    expect(find()).toBe(`${at}/Films/It's an Invented Film (2020)/film.MKV`);
    rmSync(at, { recursive: true });
  });
});

describe("a folder on this host that does not exist", () => {
  // Synology's Docker does not create a missing bind source; the engine's own words for the Mounts API differ
  const synology = "POST /containers/3f2a/start: 500 Bind mount failed: '/srv/media' does not exist";
  const mounts = 'invalid mount config for type "bind": bind source path does not exist: /srv/media';

  it("is named, with what to do, instead of Docker's raw error", () => {
    for (const e of [synology, mounts]) {
      const m = missingFolder(e);
      expect(m).toMatch(/^The folder \/srv\/media does not exist on this host\. Create it first/);
      expect(m).not.toMatch(/POST \/containers/);
      expect(m).not.toMatch(/Synology|File Station/);
      expect(missingFolder(e, true)).toMatch(/Create it first in File Station, inside a shared folder/);
    }
    expect(missingFolder("port is already allocated")).toBeUndefined();
  });

  it("fails the storage check with that sentence", async () => {
    const docker = {
      hasImage: async () => true,
      listVolumes: async () => [],
      runOnce: async () => {
        throw new Error(synology);
      },
    } as unknown as Docker;
    const c = parseConfig({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
      plugins: ["core", "downloads"],
    });
    const r = await checkStorage(docker, c);
    expect(r.ok).toBe(false);
    expect(r.error).not.toMatch(/File Station/); // this Docker does not say what it runs on
    Object.assign(docker, { info: async () => ({ OperatingSystem: "Synology NAS" }) });
    expect((await checkStorage(docker, c)).error).toMatch(/File Station/);
    expect(r.error).toMatch(/^The folder \/srv\/media does not exist on this host/);
    expect(r.error).not.toMatch(/containers\/3f2a/);
  });
});

describe("the media folder suggested for this host", () => {
  const listing = (...paths: string[]) =>
    paths.map((p) => `${p.includes("edia") ? "1026 100" : "0 0"} ${p}`).join("\n");

  it("is a Synology's shared folder for media, on whichever volume it is", () => {
    const owner = { uid: 1026, gid: 100 };
    const one = listing("/volume1", "/srv", "/volume1/@docker", "/volume1/docker", "/volume1/video", "/volume1/Media");
    expect(suggestFolder(one)).toEqual({ media: "/volume1/Media", owner, root: "/volume1" });
    const two = listing("/volume10", "/volume2", "/volume2/homes", "/volume10/media");
    expect(suggestFolder(two)).toEqual({ media: "/volume10/media", owner, root: "/volume10" });
  });

  it("is a QNAP's or an Unraid's own", () => {
    const qnap = listing("/share", "/share/CACHEDEV1_DATA", "/share/Public", "/share/Multimedia");
    expect(suggestFolder(qnap)).toMatchObject({ media: "/share/Multimedia", root: "/share" });
    const unraid = listing("/mnt/user", "/mnt/user/appdata", "/mnt/user/media");
    expect(suggestFolder(unraid)).toMatchObject({ media: "/mnt/user/media", root: "/mnt/user" });
  });

  it("is none on a NAS without such a folder: a path that does not exist would only fail", () => {
    const synology = listing("/volume1", "/volume2", "/srv", "/volume1/docker", "/volume1/homes");
    expect(suggestFolder(synology)).toEqual({ media: null, root: "/volume1" });
    expect(suggestFolder(listing("/mnt/user", "/srv", "/mnt/user/appdata"))).toEqual({
      media: null,
      root: "/mnt/user",
    });
  });

  it("is /srv/media on a plain Linux host, also with a /share of its own", () => {
    expect(suggestFolder(listing("/srv"))).toEqual({ media: "/srv/media", root: null });
    expect(suggestFolder(listing("/srv", "/share", "/share/backup"))).toEqual({ media: "/srv/media", root: null });
    expect(suggestFolder("")).toEqual({ media: null, root: null });
  });

  it("comes from a read-only look at the host that follows a QNAP's links", async () => {
    const root = mkdtempSync(join(tmpdir(), "loge-suggest-"));
    try {
      mkdirSync(join(root, "srv"));
      mkdirSync(join(root, "share/CACHEDEV1_DATA/Multimedia"), { recursive: true });
      symlinkSync("CACHEDEV1_DATA/Multimedia", join(root, "share/Multimedia"));
      const mounts: string[][] = [];
      const docker = {
        hasImage: async () => true,
        runOnce: async (_image: string, cmd: string[], m: string[]) => {
          mounts.push(m);
          expect(cmd).toEqual(["sh", "-c", SUGGEST_SCRIPT, "sh", "/host"]);
          return { code: 0, output: execFileSync("sh", ["-c", SUGGEST_SCRIPT, "sh", root]).toString() };
        },
      } as unknown as Docker;
      expect(await suggestMedia(docker)).toMatchObject({ media: "/share/Multimedia", root: "/share" });
      expect(mounts).toEqual([["/:/host:ro"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
