// Job "first-imports": the first titles of a library that was empty when it was made, downloaded or copied there by the
// user. Jellyfin watches a folder only once a scan has found something in it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { Store } from "../src/secrets.ts";
import { firstImports } from "../src/wire/jellyfin.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Jellyfin, Radarr and Sonarr with these files (paths as Jellyfin sees them) and nothing in the libraries. */
function stack(files: string[] = []) {
  const s = {
    files,
    titles: { Movie: 0, Series: 0 } as Record<string, number>,
    known: [] as string[],
    running: false,
    radarrHasFile: false,
    scans: 0,
    listed: 0,
  };
  const answer = (x: unknown) => new Response(JSON.stringify(x));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      if (u.hostname === "radarr") return answer([{ hasFile: s.radarrHasFile }]);
      if (u.hostname === "sonarr") return answer([]);
      switch (u.pathname) {
        case "/Library/VirtualFolders":
          return answer([
            { Name: "Movies", Locations: ["/media/Movies"], ItemId: "m" },
            { Name: "Shows", Locations: ["/media/TV"], ItemId: "s" },
          ]);
        case "/Items":
          return answer({ TotalRecordCount: s.titles[u.searchParams.get("IncludeItemTypes") ?? ""] });
        case "/Library/PhysicalPaths":
          return answer(s.known);
        case "/ScheduledTasks":
          return answer([{ Key: "RefreshLibrary", State: s.running ? "Running" : "Idle" }]);
        case "/Library/Refresh":
          expect(init?.method).toBe("POST");
          s.scans++;
          return new Response(null, { status: 204 });
        case "/Environment/DirectoryContents": {
          s.listed++;
          const dir = `${u.searchParams.get("path")}/`;
          const below = s.files.filter((f) => f.startsWith(dir)).map((f) => f.slice(dir.length).split("/"));
          return answer(
            [...new Map(below.map((p) => [p[0], p.length > 1])).entries()].map(([Name, folder]) => ({
              Name,
              Path: dir + Name,
              Type: folder ? "Directory" : "File",
            })),
          );
        }
      }
      return new Response("{}", { status: 200 });
    }),
  );
  const config = parseConfig({
    version: 1,
    storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
    mode: "download",
    plugins: ["core", "downloads"],
  });
  const store = new Store(mkdtempSync(join(tmpdir(), "loge-first-titles-")));
  const secrets = new Secrets(store, config);
  for (const k of ["jellyfin", "sonarr", "radarr"]) secrets.set(`${k}.apikey`, "key");
  const ctx: Ctx = {
    config,
    store,
    secrets,
    docker: {} as Docker,
    url: (svc) => `http://${svc}`,
    container: () => "box",
    log: () => {},
  };
  return { s, job: () => firstImports(ctx) };
}

it("scans once for a series the user copied into a library that was empty", async () => {
  const { s, job } = stack(["/media/TV/Example Show (2020)/Season 01/Example Show S01E01.mkv"]);
  expect(await job()).toEqual({ status: "done", detail: "library scan for the first titles in Shows" });
  expect(s.scans).toBe(1);
  // the scan found it: Jellyfin watches the folder from now on, and nothing is listed again for it
  s.titles.Series = 1;
  s.known = ["/media/TV"];
  s.listed = 0;
  expect((await job()).status).toBe("ok");
  expect(s.scans).toBe(1);
  expect(s.listed).toBe(1); // only the films' folder, which is still empty
});

it("scans for a film without a folder of its own, and for one Radarr downloaded", async () => {
  const own = stack(["/media/Movies/Example Film (2020).MP4"]);
  await own.job();
  expect(own.s.scans).toBe(1);
  const downloaded = stack();
  downloaded.s.radarrHasFile = true;
  expect((await downloaded.job()).detail).toMatch(/Movies$/);
});

it("does not scan empty folders, or ones without a video", async () => {
  const { s, job } = stack(["/media/Movies/readme.txt", "/media/Movies/@eaDir/x.mkv", "/media/TV/Show/poster.jpg"]);
  expect(await job()).toEqual({ status: "ok", detail: "libraries up to date" });
  expect(s.scans).toBe(0);
});

it("leaves a running scan alone, and does not scan every five minutes for files Jellyfin makes nothing of", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { s, job } = stack(["/media/Movies/odd/odd.mkv"]);
  s.running = true;
  expect((await job()).status).toBe("ok");
  expect(s.scans).toBe(0);
  s.running = false;
  await job();
  expect(s.scans).toBe(1);
  s.known = ["/media/Movies"];
  vi.setSystemTime(Date.now() + 5 * 60_000);
  expect((await job()).status).toBe("ok");
  expect(s.scans).toBe(1);
  // on a NAS the folder can be known and still not be watched: tried again after a while
  vi.setSystemTime(Date.now() + 60 * 60_000);
  await job();
  expect(s.scans).toBe(2);
});

it("does not open every folder of a large tree", async () => {
  const { s, job } = stack(Array.from({ length: 500 }, (_, i) => `/media/Movies/Folder ${i}/notes.txt`));
  await job();
  expect(s.listed).toBeLessThanOrEqual(50);
});
