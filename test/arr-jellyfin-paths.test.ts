// Sonarr and Radarr tell Jellyfin about new files: under the path an adopted Jellyfin has the library at.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { Store } from "../src/secrets.ts";
import { jellyfinNotify } from "../src/wire/arr.ts";

interface Entry {
  id?: number;
  name: string;
  implementation: string;
  fields: { name: string; value?: unknown }[];
}
afterEach(() => vi.unstubAllGlobals());

const bind = (Source: string, Destination: string) => ({ Type: "bind", Source, Destination, RW: true });
const value = (e: Entry | undefined, name: string) => e?.fields.find((f) => f.name === name)?.value;

/** One of the two apps; `mounts` are those of an adopted Jellyfin. */
function world() {
  const saved: Entry[] = [];
  const writes: string[] = [];
  const template: Entry = {
    name: "",
    implementation: "MediaBrowser",
    // as the apps list them: an empty text has no value
    fields: ["host", "port", "useSsl", "apiKey", "notify", "updateLibrary", "mapFrom", "mapTo"].map((name) => ({
      name,
    })),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace("/api/v3", "");
      if (path === "/notification/schema") return Response.json([template]);
      if (!init?.body) return Response.json(saved);
      writes.push(init.method ?? "POST");
      const e = JSON.parse(String(init.body)) as Entry;
      e.id ??= 5;
      saved.splice(0, 1, e);
      return Response.json(e);
    }),
  );
  const store = new Store(mkdtempSync(join(tmpdir(), "loge-paths-")));
  const run = (app: "radarr" | "sonarr", mounts?: ReturnType<typeof bind>[]) => {
    const config = parseConfig({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
      plugins: ["core", "downloads"],
      mode: "download",
      ...(mounts ? { adopt: { jellyfin: { container: "jf" } } } : {}),
    });
    const secrets = new Secrets(store, config);
    secrets.set(`${app}.apikey`, "appkey");
    const at = { service: "jellyfin", name: "jf", host: "jellyfin", port: 8096, urlBase: "", onNetwork: true, mounts };
    if (mounts) store.set("adopt.resolved", { jellyfin: at });
    const ctx: Ctx = {
      config,
      store,
      secrets,
      docker: {} as Docker,
      url: (s) => `http://${s}`,
      container: () => undefined,
      log: () => {},
    };
    writes.length = 0;
    return jellyfinNotify(ctx, app, "jfkey");
  };
  const maps = () => [value(saved[0], "mapFrom"), value(saved[0], "mapTo")];
  return { saved, writes, run, maps };
}

describe("the path Sonarr and Radarr give Jellyfin", () => {
  it("needs no mapping with Loge's own Jellyfin, and an empty one is not written again", async () => {
    const w = world();
    expect(await w.run("radarr")).toEqual({ status: "done", detail: "library updates" });
    expect(w.maps()).toEqual(["", ""]);
    for (const empty of ["", null, undefined]) {
      for (const f of w.saved[0]?.fields ?? []) if (f.name.startsWith("map")) f.value = empty;
      expect(await w.run("radarr")).toEqual({ status: "ok", detail: "library updates" });
      expect(w.writes).toEqual([]);
    }
  });

  it.each([
    ["radarr", "Movies"],
    ["sonarr", "TV"],
  ] as const)("is the one an adopted Jellyfin uses (%s)", async (app, folder) => {
    const w = world();
    const mounts = [bind("/srv/media", "/data/library")];
    const detail = `library updates (/media/${folder} is /data/library/${folder} in your Jellyfin)`;
    expect(await w.run(app, mounts)).toEqual({ status: "done", detail });
    expect(w.maps()).toEqual([`/media/${folder}`, `/data/library/${folder}`]);
    expect(await w.run(app, mounts)).toEqual({ status: "ok", detail });
    expect(w.writes).toEqual([]);
  });

  it("is added to a connection from before, and goes when it is no longer needed", async () => {
    const w = world();
    await w.run("radarr", [bind("/srv/media", "/media")]);
    expect(w.maps()).toEqual(["", ""]);
    expect((await w.run("radarr", [bind("/srv/media/Movies", "/data/films")])).status).toBe("done");
    expect(w.writes).toEqual(["PUT"]);
    expect(w.maps()).toEqual(["/media/Movies", "/data/films"]);
    expect((await w.run("radarr", [bind("/srv/media", "/media")])).status).toBe("done");
    expect(w.writes).toEqual(["PUT"]);
    expect(w.maps()).toEqual(["", ""]);
  });

  it("is left out when the adopted Jellyfin does not see the folder", async () => {
    const w = world();
    expect(await w.run("sonarr", [bind("/srv/other", "/data")])).toEqual({ status: "done", detail: "library updates" });
    expect(w.maps()).toEqual(["", ""]);
  });
});
