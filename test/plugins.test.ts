import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { containerSpec, type Service, specHash, versions, volumesOf } from "../src/catalog.ts";
import { configSchema, parseConfig } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import { Docker } from "../src/docker.ts";
import { setOwnImageForTest } from "../src/own-image.ts";
import { activePlugins, jobs, services, siteHosts, steps } from "../src/plugins/index.ts";
import {
  arrApps,
  goOnWithout,
  META,
  PLUGIN_IDS,
  pluginProblems,
  serviceName,
  unavailable,
} from "../src/plugins/meta.ts";
import { Store } from "../src/secrets.ts";
import { profileFor, subtitleLanguages } from "../src/wire/bazarr.ts";
import { recyclarrYaml } from "../src/wire/recyclarr.ts";

const dir = mkdtempSync(join(tmpdir(), "loge-plugins-"));
const raw = {
  version: 1,
  storage: { media: "/m", downloads: "/m/dl" },
  admin: { passwordFile: "/x" },
  mode: "hybrid",
  plugins: ["core", "requests", "downloads", "streaming", "subtitles", "audiobooks", "favourites"],
};
const all = parseConfig(raw);
const secrets = new Secrets(new Store(dir), all);

describe("going on without a service that does not start", () => {
  const on = all.plugins;
  const video = ["movies", "series"] as const;

  it("names every container of a plugin it can switch off", () => {
    setOwnImageForTest("example/loge:1");
    const all = parseConfig({ ...raw, plugins: [...PLUGIN_IDS] });
    const made = services(all, secrets);
    setOwnImageForTest(undefined);
    for (const id of PLUGIN_IDS) {
      const { skippable, kind } = META[id];
      if (!skippable) continue;
      expect(kind).toBe("optional");
      expect(made.filter((s) => s.plugin === id).map((s) => s.id)).toEqual(skippable);
      // switching it off leaves a configuration that is still valid
      expect(
        pluginProblems(
          all.plugins.filter((p) => p !== id),
          all.mode,
          all.content,
        ),
      ).toEqual([]);
    }
  });

  it("offers it only when nothing else failed and something is left", () => {
    expect(goOnWithout(["audiobookshelf"], on, video)).toEqual(["audiobooks"]);
    expect(goOnWithout(["bazarr", "seerr", "bazarr"], on, video)).toEqual(["requests", "subtitles"]);
    expect(goOnWithout(["audiobookshelf", "radarr"], on, video)).toBeUndefined();
    for (const needed of ["jellyfin", "caddy", "loge", "storage"])
      expect(goOnWithout([needed], [...on, "player"], video)).toBeUndefined();
    // a port that something else has, for example: Jellyfin's own apps are left to watch in
    expect(goOnWithout(["player"], [...on, "player"], video)).toEqual(["player"]);
    expect(goOnWithout(["player", "jellyfin"], [...on, "player"], video)).toBeUndefined();
    expect(goOnWithout([], on, video)).toBeUndefined();
    // switched off already: an older result says nothing about now
    expect(goOnWithout(["audiobookshelf"], ["core", "downloads"], video)).toBeUndefined();
    // audiobooks are all the user wanted
    expect(goOnWithout(["audiobookshelf"], ["core", "audiobooks"], [])).toBeUndefined();
  });
});

describe("services by what they do (#75)", () => {
  it("has a role for every service and every step's service of every plugin", () => {
    setOwnImageForTest("example/loge:1");
    try {
      const debrid = { debrid: { provider: "torbox", keyFile: "/x" } };
      const ids = [undefined, debrid].flatMap((sources) =>
        ["domain", "tailscale"].flatMap((mode) => {
          const access = { mode, domain: "example.org" };
          const c = parseConfig({ ...raw, plugins: [...PLUGIN_IDS], access, ...(sources ? { sources } : {}) });
          return [...services(c, secrets).map((s) => s.id), ...steps(c).map((s) => s.service)];
        }),
      );
      expect(ids).toEqual(expect.arrayContaining(["bazarr", "player", "caddy", "tailscale", "torbox", "rdtclient"]));
      const images = Object.keys(versions.images).filter((id) => id !== "helper");
      for (const id of [...ids, ...images]) expect(serviceName(id), id).not.toBe(id);
    } finally {
      setOwnImageForTest(undefined);
    }
  });

  it("puts the role first, and leaves an unknown id as it is", () => {
    expect(serviceName("bazarr")).toBe("Subtitles (Bazarr)");
    expect(serviceName("radarr")).toBe("Film downloads (Radarr)");
    expect(serviceName("something-new")).toBe("something-new");
  });
});

describe("what the user watches", () => {
  const films = parseConfig({ ...raw, content: ["movies"], plugins: ["core", "downloads", "streaming", "requests"] });
  const ids = (c: typeof all) => services(c, new Secrets(new Store(dir), c)).map((x) => x.id);

  it("keeps distinct step IDs per service when the displayed text changes", () => {
    for (const cfg of [all, films]) {
      const keys = steps(cfg).map((s) => `${s.service}/${s.id}`);
      expect(new Set(keys).size).toBe(keys.length);
    }
    const labels = [all, films].map((cfg) => steps(cfg).find((s) => s.id === "apps")?.step);
    expect(labels).not.toContain(undefined);
    expect(labels[0]).not.toEqual(labels[1]);
  });

  it("runs Radarr only for films and Sonarr only for series or anime", () => {
    expect(arrApps(["movies"])).toEqual(["radarr"]);
    expect(arrApps(["anime"])).toEqual(["sonarr"]);
    expect(arrApps(["movies", "series", "anime"])).toEqual(["radarr", "sonarr"]);
    expect(ids(films)).toContain("radarr");
    expect(ids(films)).not.toContain("sonarr");
    expect(steps(films).map((s) => s.service)).not.toContain("sonarr");
    expect(steps(films).find((s) => s.id === "apps")?.needs).toEqual(["prowlarr", "radarr"]);
    expect(jobs(films).find((j) => j.id === "first-imports")?.needs).toEqual(["jellyfin", "radarr"]);
    expect(jobs(films).find((j) => j.id === "download-health")?.needs).toEqual(["prowlarr", "radarr"]);
    expect(recyclarrYaml(films)).not.toContain("sonarr:");
  });

  it("refuses video extras without films, series or anime", () => {
    expect(() => parseConfig({ ...raw, content: [], plugins: ["core", "downloads"] })).toThrow(
      /Downloads needs films or series or anime/,
    );
    expect(() => parseConfig({ ...raw, content: ["series"] })).toThrow(/Keep favourites needs films/);
    expect(parseConfig({ ...raw, content: [], plugins: ["core", "audiobooks"] }).content).toEqual([]);
    expect(unavailable("favourites", ["core", "downloads", "streaming"], "hybrid", ["series"])).toBe("needs films");
  });

  it("defaults to films and series for configs written before", () => {
    expect(all.content).toEqual(["movies", "series"]);
  });
});

describe("plugin rules", () => {
  it("accepts every plugin in hybrid mode", () => {
    expect(pluginProblems(all.plugins, "hybrid")).toEqual([]);
  });

  it("refuses impossible combinations with a sentence", () => {
    expect(() => parseConfig({ ...raw, mode: "streaming", plugins: ["core", "streaming", "subtitles"] })).toThrow(
      /Subtitles needs Downloads/,
    );
    expect(() => parseConfig({ ...raw, mode: "download", plugins: ["core", "downloads", "favourites"] })).toThrow(
      /Keep favourites only works in mode Hybrid/,
    );
    expect(() => parseConfig({ ...raw, plugins: ["core", "nope"] })).toThrow();
  });

  it("says why a plugin cannot be switched on", () => {
    expect(unavailable("subtitles", ["core", "streaming"], "streaming")).toBe(
      "needs Downloads, which mode Streaming only does not have",
    );
    expect(unavailable("favourites", ["core", "downloads"], "download")).toBe("only in mode Hybrid");
    expect(unavailable("audiobooks", ["core"], "streaming")).toBeUndefined();
  });

  it("keeps old configs valid (B0/B1 plugin lists)", () => {
    const old = configSchema.parse({ ...raw, plugins: ["core", "requests", "downloads", "streaming"] });
    expect(old.access.hosts.audiobooks).toBe("books");
  });
});

describe("plugin manifests", () => {
  it("collects services from the active plugins", () => {
    const ids = services(all, secrets).map((s) => s.id);
    expect(ids).toContain("bazarr");
    expect(ids).toContain("audiobookshelf");
    expect(new Set(ids).size).toBe(ids.length);
    const bazarr = services(all, secrets).find((s) => s.id === "bazarr");
    // same /media path as Sonarr/Radarr, so subtitles land next to the video without path mapping
    expect(bazarr?.spec.mounts).toContain("/m:/media");
  });

  it("gives Bazarr a host name of its own, and no other container one (#248)", async () => {
    const made = services(all, secrets);
    const bazarr = made.find((s) => s.id === "bazarr") as Service;
    expect(bazarr.spec.hostname).toBe("bazarr");
    expect(made.filter((s) => s.spec.hostname).map((s) => s.id)).toEqual(["bazarr"]);
    // a Bazarr made before gets it at the next Apply; every other container keeps its hash and stays
    const before = { ...bazarr, spec: { ...bazarr.spec, hostname: undefined } };
    expect(specHash(before)).not.toBe(specHash(bazarr));

    let body = "";
    const server = createServer((req, res) => {
      req.on("data", (d) => {
        body += d;
      });
      req.on("end", () => {
        res.writeHead(req.url === "/version" ? 200 : 201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(req.url === "/version" ? { ApiVersion: "1.47" } : { Id: "x" }));
      });
    });
    const socket = join(dir, "docker.sock");
    await new Promise<void>((ok) => server.listen(socket, ok));
    try {
      await new Docker(socket).create(containerSpec(bazarr, specHash(bazarr)));
    } finally {
      server.close();
    }
    expect(JSON.parse(body).Hostname).toBe("bazarr");
  });

  it("collects steps and jobs only from active plugins", () => {
    const minimal = parseConfig({ ...raw, mode: "download", plugins: ["core", "downloads"] });
    expect(steps(minimal).some((s) => s.service === "bazarr")).toBe(false);
    expect(jobs(minimal).map((j) => j.id)).toEqual(["settings-backup", "first-imports", "download-health"]);
    expect(jobs(all).map((j) => j.id)).toEqual(["settings-backup", "first-imports", "download-health", "favourites"]);
    const streaming = jobs(parseConfig({ ...raw, mode: "streaming", plugins: ["core", "streaming"] }));
    expect(streaming.map((j) => j.id)).toEqual(["settings-backup"]);
    // Caddy fronts the services in every access mode but "proxy" (UX4)
    expect(activePlugins(minimal).map((p) => p.id)).toEqual(["core", "downloads", "access"]);
    expect(activePlugins({ ...minimal, access: { ...minimal.access, mode: "proxy" } }).map((p) => p.id)).toEqual([
      "core",
      "downloads",
    ]);
  });

  it("serves Audiobookshelf below the domain when it is on", () => {
    const dom = parseConfig({ ...raw, access: { mode: "domain", domain: "example.org" } });
    expect(siteHosts(dom).map((h) => h.host)).toEqual([
      "watch.example.org",
      "requests.example.org",
      "books.example.org",
      "loge.example.org",
    ]);
    expect(services(dom, secrets).find((s) => s.id === "caddy")?.spec.env?.CADDYFILE).toContain(
      "reverse_proxy audiobookshelf:13378",
    );
  });
});

describe("audiobookshelf's port", () => {
  it("is above 1024 inside its container, so a kernel before 4.11 lets the storage user bind it", () => {
    const abs = services(all, secrets).find((s) => s.id === "audiobookshelf");
    expect(abs?.spec.user).toBe(`${all.storage.uid}:${all.storage.gid}`);
    expect(abs?.port).toBe(13378);
    expect(abs?.spec.env?.PORT).toBe("13378");
    expect(abs?.lanPort).toBe(13378); // the LAN port, served by Caddy, stays
    // an install from before gets a new container on its next Apply; the volumes stay the same
    const before = { ...abs, port: 80, spec: { ...abs?.spec, env: { TZ: abs?.spec.env?.TZ } } } as Service;
    expect(specHash(before)).not.toBe(specHash(abs as Service));
    expect(volumesOf(before)).toEqual(volumesOf(abs as Service));
  });
});

describe("bazarr", () => {
  it("builds the language profile from the language preset", () => {
    const de = parseConfig({ ...raw, presets: { language: { prefer: ["original", "de", "en"], require: [] } } });
    expect(subtitleLanguages(de)).toEqual(["de", "en"]);
    expect(subtitleLanguages(parseConfig({ ...raw, presets: { language: { prefer: ["original"] } } }))).toEqual(["en"]);
    const p = profileFor(de, 1);
    expect(p.items.map((i) => [i.id, i.language, i.hi, i.forced])).toEqual([
      [1, "de", "False", "False"],
      [2, "en", "False", "False"],
    ]);
  });
});
