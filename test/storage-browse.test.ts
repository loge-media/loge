// Folders on this host: the folder picker's helper sees the host's / read-only, with a mount Docker accepts whether /
// is a shared mount (most Linux hosts) or a private one (Synology DSM); a folder that is not there is named in words.
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import type { Docker } from "../src/docker.ts";
import { browse, checkStorage, missingFolder } from "../src/storage.ts";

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

describe("a folder on this host that does not exist", () => {
  // Synology's Docker does not create a missing bind source; the engine's own words for the Mounts API differ
  const synology = "POST /containers/3f2a/start: 500 Bind mount failed: '/srv/media' does not exist";
  const mounts = 'invalid mount config for type "bind": bind source path does not exist: /srv/media';

  it("is named, with what to do, instead of Docker's raw error", () => {
    for (const e of [synology, mounts]) {
      const m = missingFolder(e);
      expect(m).toMatch(/^The folder \/srv\/media does not exist on this host\. Create it first/);
      expect(m).not.toMatch(/POST \/containers/);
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
    expect(r.error).toMatch(/^The folder \/srv\/media does not exist on this host/);
    expect(r.error).not.toMatch(/containers\/3f2a/);
  });
});
