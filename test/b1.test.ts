import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { caddyfile, isPrivate } from "../src/access.ts";
import {
  configSchema,
  forbiddenHostPath,
  nasVolume,
  parseConfig,
  redactMountError,
  storageLayout,
} from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import { choices, scanDrm } from "../src/hardware.ts";
import { services, siteHosts } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";

const dir = mkdtempSync(join(tmpdir(), "loge-b1-"));
const pwFile = join(dir, "nas.pass");
writeFileSync(pwFile, "se,cret\n");
const base = configSchema.parse({
  version: 1,
  storage: { media: "/m", downloads: "/m/dl" },
  admin: { passwordFile: "/x" },
});
const smb = parseConfig({
  version: 1,
  storage: {
    nas: { type: "smb", server: "nas.lan", share: "media", user: "loge", passwordFile: pwFile },
    media: "/",
    downloads: "/downloads",
  },
  admin: { passwordFile: "/x" },
});

describe("storage paths", () => {
  it("refuses system paths and the root", () => {
    expect(forbiddenHostPath("/")).toMatch(/root/);
    expect(forbiddenHostPath("/etc/x")).toMatch(/system/);
    expect(forbiddenHostPath("/var/run/docker.sock")).toMatch(/system/);
    expect(forbiddenHostPath("/srv/../etc")).toMatch(/\.\./);
    expect(forbiddenHostPath("/srv/media")).toBeUndefined();
    expect(forbiddenHostPath("/home/me/media")).toBeUndefined();
    expect(() => parseConfig({ ...base, storage: { ...base.storage, media: "/proc" } })).toThrow(/system path/);
  });

  it("refuses a folder that holds a system path (#76)", () => {
    expect(forbiddenHostPath("/var")).toMatch(/system path/);
    expect(forbiddenHostPath("/var/")).toMatch(/system path/);
    expect(forbiddenHostPath("/var/lib")).toBe("it holds /var/lib/docker, which is a system path");
    for (const p of ["/var/media", "/var/library", "/srv", "/mnt/disk1", "/home", "/opt", "/data"])
      expect(forbiddenHostPath(p), p).toBeUndefined();
    expect(() => parseConfig({ ...base, storage: { ...base.storage, downloads: "/var/lib" } })).toThrow(
      /storage\.downloads: .*\/var\/lib\/docker/,
    );
  });

  it.skipIf(process.platform === "win32")("takes no Windows path for the server", () => {
    // a container cannot be given a Windows folder (test/desktop.test.ts has them on Windows)
    expect(forbiddenHostPath("C:\\Users\\me\\Videos")).toMatch(/absolute/);
    expect(forbiddenHostPath("C:/media")).toMatch(/absolute/);
    // a backslash is part of a name here
    expect(forbiddenHostPath("/srv/a\\..\\b")).toBeUndefined();
  });

  it("mounts the NAS as a Docker volume with escaped cifs options", () => {
    const v = nasVolume(smb, "/", "media");
    expect(v.name).toMatch(/^loge-nas-media-[0-9a-f]{8}$/);
    expect(v.driverOpts).toMatchObject({ type: "cifs", device: "//nas.lan/media" });
    expect(v.driverOpts.o).toContain("password=se,,cret");
    expect(v.driverOpts.o).toContain("uid=1000");
    // one mount for media + downloads below it (hardlinks), by volume name
    expect(storageLayout(smb)).toMatchObject({ mounts: [`${v.name}:/media`], downloads: "/media/downloads" });
    // another password → another volume, so containers are recreated with the new login
    const other = { ...smb, storage: { ...smb.storage, uid: 1001 } };
    expect(nasVolume(other, "/", "media").name).not.toBe(v.name);
  });

  it("builds NFS volumes from the export and sub-path", () => {
    const nfs = parseConfig({
      version: 1,
      storage: {
        nas: { type: "nfs", server: "10.0.0.5", export: "/volume1/media" },
        media: "/films",
        downloads: "/dl",
      },
      admin: { passwordFile: "/x" },
    });
    const l = storageLayout(nfs);
    expect(l.mounts).toHaveLength(2);
    expect(nasVolume(nfs, "/films", "media").driverOpts).toEqual({
      type: "nfs",
      device: ":/volume1/media/films",
      o: "addr=10.0.0.5,nfsvers=4.1,rw,hard,noatime",
    });
  });

  it("hides passwords in mount errors", () => {
    expect(redactMountError("data: username=a,password=x,,y,vers=3.0: denied")).toBe(
      "data: username=a,password=***,vers=3.0: denied",
    );
  });
});

describe("access", () => {
  const dom = parseConfig({
    ...base,
    access: { mode: "domain", domain: "example.org", email: "a@example.org", acme: { ca: "https://pebble:14000/dir" } },
    plugins: ["core", "requests"],
  });

  it("needs a domain in domain mode", () => {
    expect(() => parseConfig({ ...base, access: { mode: "domain" } })).toThrow(/access.domain/);
  });

  it("writes a Caddyfile for Jellyfin, Seerr and the panel", () => {
    expect(siteHosts(dom).map((h) => h.host)).toEqual([
      "watch.example.org",
      "requests.example.org",
      "loge.example.org",
    ]);
    const f = caddyfile(dom, siteHosts(dom)).text;
    expect(f).toContain("acme_ca https://pebble:14000/dir");
    expect(f).toContain("email a@example.org");
    expect(f).toMatch(/watch\.example\.org \{\n\tencode zstd gzip\n\treverse_proxy jellyfin:8096 \{\n/);
    expect(f).toContain("reverse_proxy loge-panel:8080");
    const caddy = services(dom, new Secrets(new Store(dir), dom)).find((s) => s.id === "caddy");
    // since UX4 also the services' LAN ports (test/ux4.test.ts)
    expect(caddy?.ports).toMatchObject({ 80: "80/tcp", 443: "443/tcp", "0.0.0.0:8096": "8096/tcp" });
    expect(caddy?.spec.env?.CADDYFILE).toContain("acme_ca https://pebble:14000/dir");
  });

  it("knows private addresses", () => {
    expect(["10.1.2.3", "192.168.1.2", "172.20.0.1", "100.100.1.1", "fd00::1"].every(isPrivate)).toBe(true);
    expect(["8.8.8.8", "172.32.0.1", "2a01::1"].some(isPrivate)).toBe(false);
  });
});

describe("hardware", () => {
  it("reads render nodes from sysfs", () => {
    const sys = join(dir, "drm");
    mkdirSync(join(sys, "renderD128", "device"), { recursive: true });
    writeFileSync(join(sys, "renderD128", "device", "vendor"), "0x8086\n");
    mkdirSync(join(dir, "drivers", "i915"), { recursive: true });
    symlinkSync(join(dir, "drivers", "i915"), join(sys, "renderD128", "device", "driver"));
    mkdirSync(join(sys, "card0"));
    expect(scanDrm(sys)).toEqual([{ node: "/dev/dri/renderD128", vendor: "intel", driver: "i915" }]);
  });

  it("offers what works and says what is missing", () => {
    expect(
      choices([{ node: "/dev/dri/renderD128", vendor: "intel", driver: "i915" }], { toolkit: false }).options,
    ).toEqual(["qsv", "vaapi"]);
    const nv = choices([{ node: "/dev/dri/renderD128", vendor: "nvidia", driver: "nvidia" }], {
      driver: "580.1",
      toolkit: false,
    });
    expect(nv.options).toEqual([]);
    expect(nv.notes[0]).toMatch(/Container Toolkit/);
    expect(choices([], { toolkit: false }).notes[0]).toMatch(/CPU/);
  });

  it("passes the device to Jellyfin", () => {
    const c = { ...base, hardware: { transcode: "vaapi" as const } };
    const jf = services(c, new Secrets(new Store(dir), c)).find((s) => s.id === "jellyfin");
    expect(jf?.spec.devices).toEqual(["/dev/dri"]);
  });
});

describe("state.json", () => {
  it("keeps keys written by another Store on the same data dir (panel + engine run)", () => {
    const d = mkdtempSync(join(tmpdir(), "loge-state-"));
    const panel = new Store(d);
    const engine = new Store(d);
    expect(panel.get("x")).toBeUndefined();
    engine.set("aiostreams", { uuid: "u" });
    panel.set("panel.lastRun", { ok: true });
    expect(new Store(d).get("aiostreams")).toEqual({ uuid: "u" });
    panel.set("panel.lastRun", undefined);
    expect(new Store(d).get("panel.lastRun")).toBeUndefined();
  });
});

describe("mount errors", () => {
  it("explains the usual NAS failures", async () => {
    const { mountHint } = await import("../src/storage.ts");
    expect(mountHint("failed to mount local volume: mount //x/y ... : permission denied")).toMatch(/refused the login/);
    expect(mountHint("failed to mount local volume: ... connection timed out")).toMatch(/not reachable/);
    expect(mountHint("cannot write")).toBe("");
  });
});
