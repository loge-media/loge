import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { scan } from "../scripts/check-sources.ts";
import { specHash } from "../src/catalog.ts";
import { type Config, configSchema, downloadClient, loadConfig, storageLayout } from "../src/config.ts";

type Lang = Config["presets"]["language"]["prefer"][number];

import { Secrets } from "../src/ctx.ts";
import { tar, untarFirst } from "../src/docker.ts";
import { services } from "../src/plugins/index.ts";
import { portHint } from "../src/reconcile.ts";
import { Store } from "../src/secrets.ts";
import { cmpVersion } from "../src/version.ts";
import { buildConfig, catalogLanguage, cutList, languageRanking } from "../src/wire/aiostreams.ts";
import { qbitHash } from "../src/wire/downloads.ts";
import { recyclarrYaml } from "../src/wire/recyclarr.ts";

const example = loadConfig(new URL("../docs/example/loge.yaml", import.meta.url).pathname);
const base = configSchema.parse({
  version: 1,
  storage: { media: "/m", downloads: "/m/dl" },
  admin: { passwordFile: "/x" },
});

describe("config", () => {
  it("parses the example", () => {
    expect(example.plugins).toEqual(["core", "requests", "downloads", "streaming"]);
    expect(example.sources.indexers).toEqual([]);
    expect(downloadClient(example)).toBe("rdtclient");
    expect(downloadClient(base)).toBe("qbittorrent");
  });

  it("uses one mount when downloads sit below media (hardlinks)", () => {
    expect(storageLayout(base)).toMatchObject({ mounts: ["/m:/media"], downloads: "/media/dl" });
    const apart = { ...base, storage: { ...base.storage, downloads: "/scratch" } };
    expect(storageLayout(apart)).toMatchObject({
      mounts: ["/m:/media", "/scratch:/downloads"],
      downloads: "/downloads",
    });
  });
});

describe("catalog", () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-"));
  const secrets = new Secrets(new Store(dir), example);

  it("maps plugins to containers", () => {
    const ids = services(example, secrets).map((s) => s.id);
    expect(ids).toEqual([
      "jellyfin",
      "prowlarr",
      "sonarr",
      "radarr",
      "flaresolverr",
      "rdtclient",
      "recyclarr",
      "aiostreams",
      "seerr",
      "caddy",
    ]);
    expect(services({ ...example, plugins: ["core"] }, secrets).map((s) => s.id)).toEqual(["jellyfin", "caddy"]);
  });

  it("keeps API keys stable and the spec hash deterministic", () => {
    const a = services(example, secrets);
    const b = services(example, secrets);
    expect(a.map(specHash)).toEqual(b.map(specHash));
    const sonarr = a.find((s) => s.id === "sonarr");
    expect(sonarr?.spec.env?.SONARR__AUTH__APIKEY).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("tar", () => {
  it("round-trips a file", () => {
    const t = tar([{ path: "dir/file.txt", content: "hello\n" }]);
    expect(t.length % 512).toBe(0);
    expect(untarFirst(t)?.toString()).toBe("hello\n");
  });
});

describe("aiostreams config", () => {
  const presets = [
    {
      ID: "tmdb-addon",
      NAME: "TMDB",
      SUPPORTED_RESOURCES: ["catalog", "meta"],
      OPTIONS: [{ id: "timeout", default: 7000 }],
    },
    {
      ID: "addon-a",
      NAME: "A",
      SUPPORTED_RESOURCES: ["stream"],
      OPTIONS: [
        { id: "timeout", default: 9000 },
        { id: "x", default: 1 },
      ],
    },
  ];

  it("has only the meta catalog when no add-ons are configured", () => {
    const c = buildConfig(example, presets, "k");
    expect(c.presets.map((p) => p.type)).toEqual(["tmdb-addon"]);
    expect(c.services).toEqual([{ id: "torbox", enabled: true, credentials: { apiKey: "k" } }]);
    expect(c.excludedStreamTypes).toEqual(["p2p"]);
    expect(c.requiredLanguages).toEqual(["English", "German", "Unknown"]);
    expect(c.preferredLanguages).toEqual(["Original", "English"]);
  });

  it("asks TMDB in a language it has titles in, for the country where it has its own", () => {
    const options = ["de-DE", "de-AT", "de-CH", "fr-FR", "fr-CA", "pt-PT", "pt-BR"].map((value) => ({ value }));
    const m = { ...(presets[0] as (typeof presets)[number]), OPTIONS: [{ id: "language", options }] };
    const lang = (language: string, country: string) =>
      catalogLanguage({ ...example, locale: { language, country } }, m);
    expect([lang("de", "CH"), lang("fr", "CH"), lang("fr", "CA"), lang("pt", "BR"), lang("en", "CH")]).toEqual([
      "de-DE",
      "fr-FR",
      "fr-CA",
      "pt-BR",
      "en-US",
    ]);
  });

  it("ranks every listed language and keeps room for releases in the later ones (German, 2026-11-15)", () => {
    const de = {
      ...example,
      presets: { ...example.presets, language: { require: [], prefer: ["original", "en", "de"] as Lang[] } },
    };
    const c = buildConfig(de, presets, "k");
    // a release with English and German beats one with English only; a German-only one gets a reserved place
    expect(c.rankedStreamExpressions).toEqual([
      { expression: "language(streams, 'Original')", score: 4, enabled: true },
      { expression: "language(streams, 'English')", score: 2, enabled: true },
      { expression: "language(streams, 'German')", score: 1, enabled: true },
      {
        expression:
          "slice(cached(negate(language(streams, 'Original', 'English'), language(streams, 'German'))), 0, 3)",
        score: 8,
        enabled: true,
      },
    ]);
    const keys = c.sortCriteria.global.map((k) => k.key);
    expect(keys.indexOf("streamExpressionScore")).toBe(keys.indexOf("resolution") + 1);
    expect(c.deduplicator).toMatchObject({ enabled: true, cached: "single_result" });
    // without a debrid key nothing is "cached", so the reserve takes any release
    expect(buildConfig(de, presets, undefined).rankedStreamExpressions?.at(-1)?.expression).toBe(
      "slice(negate(language(streams, 'Original', 'English'), language(streams, 'German')), 0, 3)",
    );
    // no reserve for the first named language, also when "Original" comes first
    expect(languageRanking(["Original", "English"], true).map((r) => r.score)).toEqual([2, 1]);
    expect(languageRanking(["German", "Original", "English"], true).at(-1)?.expression).toBe(
      "slice(cached(negate(language(streams, 'German', 'Original'), language(streams, 'English'))), 0, 3)",
    );
    // one language: AIOStreams' own language sort is enough
    expect(languageRanking(["German"], true)).toEqual([]);
    const one = buildConfig(
      { ...example, presets: { ...example.presets, language: { require: [], prefer: ["de"] as Lang[] } } },
      presets,
      "k",
    );
    expect(one.rankedStreamExpressions).toBeUndefined();
    expect(one.sortCriteria.global.map((k) => k.key)).not.toContain("streamExpressionScore");
  });

  // what the list looks like is checked in the real AIOStreams: scripts/smoke-streams.ts
  it("keeps places for 720p on top of the list (1080p and 4K took every row)", () => {
    const c = buildConfig(example, presets, "k");
    const small = "bitrate(resolution(streams, '720p'), 1, '4 Mbps')";
    const places = (c.excludedStreamExpressions ?? []).map((e) => e.expression);
    expect(places[0]).toBe("passthrough(slice(resolution(streams, '720p'), 0, 2), 'excluded')");
    expect(places[1]).toBe(`passthrough(slice(${small}, 0, 3), 'excluded')`);
    expect(places).toContain(`passthrough(slice(language(${small}, 'English'), 0, 2), 'excluded')`);
    // an expression among the excluded ones takes out what it returns, unless that is kept like this
    for (const e of places.slice(0, -2)) expect(e).toMatch(/^passthrough\(.*, 'excluded'\)$/);
    expect(JSON.stringify(places)).not.toContain("Unknown");
    // then the list is cut: 10 per resolution, 20 in all. Not by AIOStreams' own limits, which take the places again.
    expect(places.slice(-2)).toEqual(["negate(perGroup(streams, 'resolution', 10), streams)", "slice(streams, 20)"]);
    expect(c).not.toHaveProperty("resultLimits");
  });

  it("takes a file from the debrid account only when its name proves the episode (#127)", () => {
    const own = { ID: "library", NAME: "Library", SUPPORTED_RESOURCES: ["stream"], OPTIONS: [] };
    const more = [...presets, own];
    const cfg = { ...example, sources: { ...example.sources, streamAddons: ["addon-a", "library"] } };
    const c = buildConfig(cfg, more, "k");
    // for that add-on alone: the others also find an episode under another numbering
    expect(c.presets.find((p) => p.type === "library")?.instanceId).toBe("s1");
    expect(c.seasonEpisodeMatching).toEqual({ enabled: true, strict: true, addons: ["s1"] });
    expect(c.excludedStreamExpressions?.[0]).toEqual({
      expression: "seasonPack(addon(streams, 'Library'), 'onlySeasons')",
      enabled: true,
    });
    // being in the account does not put a file first
    expect(c.sortCriteria.global.map((k) => k.key)).not.toContain("library");
    // left out for now, or not picked: no filter at all, because one without its add-on would be for every add-on
    expect(buildConfig(cfg, more, "k", ["library"])).not.toHaveProperty("seasonEpisodeMatching");
    expect(buildConfig(example, more, "k")).not.toHaveProperty("seasonEpisodeMatching");
  });

  // what they do to file names is checked in the real AIOStreams: scripts/smoke-streams.ts
  it("checks films from the debrid account by title and year (a sequel started, 2026-12-25)", () => {
    const own = (ID: string, DESCRIPTION: string) => ({
      ID,
      NAME: ID,
      DESCRIPTION,
      SUPPORTED_RESOURCES: ["stream"],
      OPTIONS: [],
    });
    const more = [
      ...presets,
      own("library", "Browse and stream from your service library."),
      own("store", "Access your debrid library through catalogs and streams."),
      own("search", "Access a crowdsourced torrent library."),
    ];
    const lang = { require: [], prefer: ["de"] as Lang[] };
    const cfg = {
      ...example,
      presets: { ...example.presets, language: lang },
      sources: { ...example.sources, streamAddons: ["store", "addon-a", "search", "library"] },
    };
    const c = buildConfig(cfg, more, "k");
    // both add-ons for own files, no other one
    expect(c.seasonEpisodeMatching?.addons).toEqual(["s0", "s3"]);
    const ranked = c.rankedStreamExpressions ?? [];
    const excluded = c.excludedStreamExpressions ?? [];
    // then the cut, which leaves out the files that go to the end
    const last = "negate(negate(rseMatched(streams, 'own: another part'), rseMatched(streams, 'own: the film'))";
    expect(excluded.splice(5)).toEqual(cutList(["German"], `${last}, rseMatched(streams, 'own film'))`));
    expect(excluded).toHaveLength(5);
    // only their films: every expression starts from this mark, and the marks do not change the order
    expect(ranked[0]?.expression).toBe(
      "/* own film */ queryType == 'movie' or queryType == 'anime.movie' ? addon(streams, 'store', 'library') : []",
    );
    for (const e of [...ranked.slice(1), ...excluded.slice(1)])
      expect(e.expression).toMatch(/rseMatched\(streams, 'own/);
    expect(ranked.every((e) => e.score === 0)).toBe(true);
    // not library(): it also finds what another add-on lists, once the file is in the account
    expect(JSON.stringify(c)).not.toContain("library(streams");
    expect(c.sortCriteria.global.map((k) => k.key)).not.toContain("streamExpressionScore");
    // AIOStreams refuses the whole config when one is longer
    for (const e of [...ranked, ...excluded]) expect(e.expression.length).toBeLessThan(3000);
    // the languages' scores stay first and still sort
    const two = buildConfig({ ...cfg, presets: example.presets }, more, "k");
    expect(two.rankedStreamExpressions?.[0]?.expression).toContain("language(streams");
    expect(two.sortCriteria.global.map((k) => k.key)).toContain("streamExpressionScore");
    // without such an add-on nothing changes
    const none = buildConfig({ ...cfg, sources: { ...cfg.sources, streamAddons: ["addon-a", "search"] } }, more, "k");
    expect(none.excludedStreamExpressions).toEqual(cutList(["German"]));
    expect(none).not.toHaveProperty("rankedStreamExpressions");
  });

  it("adds the user's add-ons with catalog defaults and rejects unknown ones", () => {
    const c = buildConfig(
      { ...example, sources: { ...example.sources, streamAddons: ["addon-a"] } },
      presets,
      undefined,
    );
    expect(c.presets[1]).toMatchObject({ type: "addon-a", options: { x: 1, timeout: 6000, resources: ["stream"] } });
    expect(c.services).toEqual([]);
    expect(() =>
      buildConfig({ ...example, sources: { ...example.sources, streamAddons: ["nope"] } }, presets, "k"),
    ).toThrow(/no add-on "nope"/);
  });

  it("leaves out add-ons that need a service nobody set up", () => {
    const more = [
      ...presets,
      { ID: "needs", NAME: "N", SUPPORTED_RESOURCES: ["stream"], SUPPORTED_SERVICES: ["torbox"], OPTIONS: [] },
      {
        ID: "p2p",
        NAME: "P",
        SUPPORTED_RESOURCES: ["stream"],
        SUPPORTED_SERVICES: ["torbox"],
        SUPPORTED_STREAM_TYPES: ["p2p", "debrid"],
        OPTIONS: [],
      },
    ];
    const cfg = { ...example, sources: { ...example.sources, streamAddons: ["addon-a", "needs", "p2p"] } };
    expect(buildConfig(cfg, more, undefined).presets.map((p) => p.type)).toEqual(["tmdb-addon", "addon-a", "p2p"]);
    expect(buildConfig(cfg, more, "k").presets.map((p) => p.type)).toEqual(["tmdb-addon", "addon-a", "needs", "p2p"]);
  });
});

describe("recyclarr", () => {
  it("picks HD or UHD TRaSH profiles", () => {
    expect(recyclarrYaml(example)).toContain("d1d67249d3890e49bc12e275d989a7e9");
    expect(recyclarrYaml({ ...example, presets: { ...example.presets, quality: "4k" } })).toContain(
      "64fb5f9858489bdac2af690e27c8f42f",
    );
  });

  it('takes 1080p with "4K preferred" when there is no 4K, and upgrades until 4K', () => {
    const y = parse(recyclarrYaml({ ...example, presets: { ...example.presets, quality: "4k" } }), {
      customTags: [{ tag: "!env_var", resolve: (v: string) => v }],
    });
    const [film] = y.radarr.radarr.quality_profiles;
    expect(film.qualities.map((q: { name: string }) => q.name)).toEqual([
      "Bluray-2160p",
      "WEB 2160p",
      "Bluray-1080p",
      "WEB 1080p",
    ]);
    expect(film.upgrade).toMatchObject({ allowed: true, until_quality: "Bluray-2160p" });
    const [show] = y.sonarr.sonarr.quality_profiles;
    expect(show.qualities.map((q: { name: string }) => q.name)).toEqual(["WEB 2160p", "WEB 1080p"]);
    expect(show.upgrade).toMatchObject({ allowed: true, until_quality: "WEB 2160p" });
    // the 1080p presets keep the guide's own list
    expect(recyclarrYaml(example)).not.toContain("qualities:");
  });
});

describe("helpers", () => {
  it("compares versions numerically", () => {
    expect(cmpVersion("0.26.30.2", "0.26.27.0")).toBeGreaterThan(0);
    expect(cmpVersion("0.26.27.0", "0.26.27.0")).toBe(0);
    // Docker's API versions: two parts, and a missing part is 0
    expect(cmpVersion("1.43", "1.47")).toBeLessThan(0);
    expect(cmpVersion("1.43", "1.43.0")).toBe(0);
  });

  it("puts a pre-release before its version, as SemVer does", () => {
    const sorted = [
      "0.2.9",
      "0.3.0-alpha",
      "0.3.0-alpha.1",
      "0.3.0-alpha.beta",
      "0.3.0-beta.2",
      "0.3.0-beta.11",
      "0.3.0-rc.1",
      "0.3.0",
      "0.3.1-rc.1",
      "0.3.1",
      "0.10.0",
    ];
    for (const [i, a] of sorted.entries())
      for (const [j, b] of sorted.entries()) expect(Math.sign(cmpVersion(a, b)), `${a} vs ${b}`).toBe(Math.sign(i - j));
    // a server on a pre-release is offered the release and what comes after it (src/releases.ts)
    expect([...sorted].reverse().sort(cmpVersion)).toEqual(sorted);
    expect(cmpVersion("0.3.0+build.5", "0.3.0")).toBe(0);
    expect(cmpVersion("0.3.0-rc.1+build.5", "0.3.0-rc.1")).toBe(0);
    // a number with leading zeros is that number, and what follows it still counts
    expect(cmpVersion("0.3.0-rc.01.9", "0.3.0-rc.1.2")).toBeGreaterThan(0);
    expect(cmpVersion("0.3.0-rc.1.2", "0.3.0-rc.01.9")).toBeLessThan(0);
    expect(cmpVersion("0.3.0-rc.01", "0.3.0-rc.1")).toBe(0);
    // numbers beyond 2^53 are not rounded
    expect(cmpVersion("1.0.0-rc.9007199254740993", "1.0.0-rc.9007199254740992")).toBeGreaterThan(0);
    expect(cmpVersion("1.0.0-rc.9007199254740992", "1.0.0-rc.9007199254740993")).toBeLessThan(0);
    // Jellyfin's plugins: four parts, no pre-release
    expect(cmpVersion("0.26.30.2", "0.26.30.10")).toBeLessThan(0);
  });

  it("writes qBittorrent's PBKDF2 format", () => {
    expect(qbitHash("pw")).toMatch(/^@ByteArray\([A-Za-z0-9+/=]{24}:[A-Za-z0-9+/=]{88}\)$/);
  });
});

describe("source-name check", () => {
  it("finds a denylisted name in any spelling", () => {
    const deny = new Set([createHash("sha256").update("fakeindexersite").digest("hex")]);
    expect(scan("ok line\nuse Fake-Indexer.Site here", deny)).toHaveLength(1);
    expect(scan("fakeIndexerSite", deny)).toHaveLength(1);
    expect(scan("fake indexer", deny)).toHaveLength(0);
  });
});

describe("port conflicts", () => {
  const allocated =
    "POST /containers/abc/start: 500 driver failed programming external connectivity on endpoint loge-jellyfin (f00): Bind for 0.0.0.0:8096 failed: port is already allocated";
  const inUse =
    "POST /containers/abc/start: 500 driver failed programming external connectivity on endpoint loge-seerr (f00): Error starting userland proxy: listen tcp4 0.0.0.0:5055: bind: address already in use";
  const old = {
    Id: "0123456789abcdef",
    Names: ["/jellyfin-old"],
    Image: "jellyfin",
    State: "running",
    Labels: {},
    Ports: [{ PrivatePort: 8096, PublicPort: 8096, Type: "tcp", IP: "0.0.0.0" }],
  };

  it("names the container that holds the port", () => {
    expect(portHint(allocated, [{ ...old, State: "exited" }, old])).toBe(
      'Port 8096 on this host is already in use by container "jellyfin-old". Stop that container, or free the port, then run Apply again. ',
    );
  });

  it("points to the host when no container publishes the port", () => {
    const hint = portHint(inUse, [old]);
    expect(hint).toMatch(/^Port 5055 on this host is already in use by a program on the host/);
    expect(hint).toContain("ss -ltnp 'sport = :5055'");
  });

  it("stays quiet on other errors", () => {
    expect(portHint("POST /containers/create: 409 Conflict. The container name is already in use", [old])).toBe("");
    expect(portHint("pull x: manifest unknown", [])).toBe("");
  });
});
