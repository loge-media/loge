// `loge compose` (#11): the containers as a Compose file, without a secret in it.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { containerSpec, type Service, specHash, volumesOf } from "../src/catalog.ts";
import { composeFile } from "../src/compose.ts";
import { type Config, parseConfig } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import { setHostForTest } from "../src/discovery.ts";
import type { Docker } from "../src/docker.ts";
import { setOwnImageForTest } from "../src/own-image.ts";
import { services } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";

const IMAGE = `sha256:${"a".repeat(64)}`;
// made up; the `$` would be a variable for Compose
const FILES: Record<string, string> = {
  "prowlarr.apikey": "prowlarr-key-1f0c",
  "sonarr.apikey": "sonarr$key-2e1d",
  "radarr.apikey": "radarr-key-3d2e",
  "aiostreams.secret": "aiostreams-secret-4c3f",
  "player.token": "player-token-5b40",
  "player.session": "player-session-9b84",
  "services.pass": "services-pass-6a51",
  "debrid.key": "debrid-key-7962",
  "nas.pass": "nas-pass-8873",
};
const docker = new Proxy({} as Docker, {
  get: (_t, k) => {
    if (k === "info") return async () => ({ ServerVersion: "29.0.0" });
    throw new Error(`docker.${String(k)} was used`);
  },
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loge-compose-"));
  mkdirSync(join(dir, "secrets"));
  for (const [f, v] of Object.entries(FILES)) writeFileSync(join(dir, "secrets", f), `${v}\n`);
  setOwnImageForTest(IMAGE);
  setHostForTest(undefined);
});
afterEach(() => {
  setOwnImageForTest(undefined);
  setHostForTest(null);
  rmSync(dir, { recursive: true, force: true });
});

const config = (over: object = {}): Config =>
  parseConfig({
    version: 1,
    storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
    mode: "hybrid",
    plugins: ["core", "downloads", "streaming", "requests"],
    ...over,
  });
const everything = () =>
  config({
    storage: {
      media: "/films",
      downloads: "/downloads",
      nas: {
        type: "smb",
        server: "192.168.1.10",
        share: "Media",
        user: "dora",
        passwordFile: join(dir, "secrets", "nas.pass"),
      },
    },
    plugins: ["core", "downloads", "streaming", "requests", "subtitles", "audiobooks", "player"],
    hardware: { transcode: "vaapi" },
    access: { mode: "tailscale" },
    sources: { debrid: { provider: "example", keyFile: join(dir, "secrets", "debrid.key") } },
  });
const wantedOf = (c: Config): Service[] => services(c, new Secrets(new Store(dir, { readOnly: true }), c));

type Written = {
  services: Record<string, Record<string, unknown>>;
  volumes: Record<string, unknown>;
  networks: Record<string, unknown>;
};
/** What Compose makes of a value: variables filled in from the files the header names, then `$$` as `$`. */
function resolved(text: string, yaml: string): string {
  return text.replace(/\$\$|\$\{(\w+):\?[^}]*\}/g, (all, name?: string) => {
    if (all === "$$") return "$";
    const file = yaml.match(new RegExp(`^# +${name} +from /data/secrets/(\\S+)`, "m"))?.[1];
    return FILES[file ?? ""] as string;
  });
}

describe("loge compose", () => {
  it.each([
    ["the example", () => config()],
    ["every plugin, a NAS, a GPU", everything],
    [
      "an NVIDIA card behind the user's own proxy",
      () => config({ hardware: { transcode: "nvenc" }, access: { mode: "proxy" } }),
    ],
  ])("has every container that Apply makes, with the same settings: %s", async (_what, make) => {
    const c = make();
    const yaml = await composeFile(dir, c, docker);
    const file = parse(yaml) as Written;
    const wanted = wantedOf(c);
    expect(Object.keys(file.services)).toEqual(wanted.map((s) => s.id));
    for (const svc of wanted) {
      const spec = containerSpec(svc, specHash(svc));
      const got = file.services[svc.id] as Record<string, never>;
      const plain = (v: unknown) => (v as string[] | undefined)?.map((x) => resolved(x, yaml));
      expect(got).toMatchObject({ image: spec.image, container_name: spec.name, restart: "unless-stopped" });
      const env = Object.entries((got.environment ?? {}) as Record<string, string>);
      expect(Object.fromEntries(env.map(([k, v]) => [k, resolved(v, yaml)]))).toEqual(spec.env ?? {});
      expect(plain(got.command)).toEqual(spec.cmd);
      expect(plain(got.entrypoint)).toEqual(spec.entrypoint);
      expect(got.volumes ?? []).toEqual(spec.mounts ?? []);
      expect(got.ports ?? []).toEqual(Object.entries(spec.ports ?? {}).map(([h, p]) => `${h}:${p}`));
      expect([got.user, got.init, got.read_only, got.hostname]).toEqual([
        spec.user,
        spec.init,
        spec.readOnly,
        spec.hostname,
      ]);
      expect(got.cap_drop).toEqual(spec.capDrop);
      expect(got.network_mode).toBe(spec.network === "host" ? "host" : undefined);
    }
    // only what exists already, by its name: neither the address nor the login of a NAS
    expect(file.networks).toEqual({ loge: { external: true } });
    const volumes = [...new Set(wanted.flatMap(volumesOf))];
    expect(file.volumes).toEqual(Object.fromEntries(volumes.map((v) => [v, { external: true }])));
  });

  it("names every secret and prints none", async () => {
    const yaml = await composeFile(dir, everything(), docker);
    for (const v of Object.values(FILES)) {
      expect(yaml).not.toContain(v);
      expect(yaml).not.toContain(v.replaceAll("$", "$$$$"));
    }
    expect(yaml).not.toContain("192.168.1.10");
    expect(yaml).toContain(
      `SECRET_KEY: \${LOGE_SECRET_AIOSTREAMS_SECRET:?its value is in /data/secrets/aiostreams.secret}`,
    );
    expect(yaml).toMatch(/^# +LOGE_SECRET_SONARR_APIKEY {2}from \/data\/secrets\/sonarr\.apikey$/m);
    // made up for the plan, as it does not exist yet: it is not written, and the file says so
    rmSync(join(dir, "secrets", "sonarr.apikey"));
    const before = readdirSync(dir, { recursive: true });
    expect(await composeFile(dir, config(), docker)).toMatch(/sonarr\.apikey \(not there yet: Apply creates it\)$/m);
    expect(readdirSync(dir, { recursive: true })).toEqual(before);
  });

  it("passes the GPU on and switches the check of the search at home off", async () => {
    const at = (yaml: string) => (parse(yaml) as Written).services;
    const all = at(await composeFile(dir, everything(), docker));
    expect(all.jellyfin?.devices).toEqual(["/dev/dri:/dev/dri:rwm"]);
    expect(all.discovery).toMatchObject({ healthcheck: { disable: true }, security_opt: ["no-new-privileges"] });
    expect(all.discovery?.networks).toBeUndefined();
    const nv = at(await composeFile(dir, config({ hardware: { transcode: "nvenc" } }), docker));
    expect(nv.jellyfin?.deploy).toEqual({
      resources: { reservations: { devices: [{ driver: "nvidia", count: "all", capabilities: ["gpu"] }] } },
    });
  });

  it("leaves adopted containers out and says so", async () => {
    const c = config({
      mode: "streaming",
      plugins: ["core", "streaming"],
      adopt: { jellyfin: { container: "films" } },
    });
    const yaml = await composeFile(dir, c, docker);
    expect(Object.keys((parse(yaml) as Written).services)).not.toContain("jellyfin");
    expect(yaml).toContain("# - your own containers that Loge only uses: films (jellyfin)");
  });

  it("warns that Caddy keeps the *arr apps closed without Loge, where Caddy is in front", async () => {
    expect(await composeFile(dir, config(), docker)).toMatch(
      /Caddy asks Loge .* before it opens prowlarr, sonarr, radarr\./,
    );
    expect(await composeFile(dir, config({ access: { mode: "proxy" } }), docker)).not.toContain("Caddy asks Loge");
  });
});
