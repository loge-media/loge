// Loge Doctor in the panel: `diagnose` gives every check of `loge doctor` an area and the panel action that may fix it,
// adds storage, sources, accounts and the playback test, and writes a support report without private names. It only reads.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { containerSpec, type Service, specHash } from "../src/catalog.ts";
import { loadConfig } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import { AREAS } from "../src/diagnosis.ts";
import type { ContainerSummary, Docker } from "../src/docker.ts";
import { type DoctorCheck, type DoctorOpts, diagnose, doctor, sanitize } from "../src/doctor.ts";
import type { RunSummary } from "../src/panel/runner.ts";
import { services } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";
import { nasVolumesFor } from "../src/storage.ts";

const NOW = Date.parse("2026-12-21T12:00:00Z");
const MIN = 60_000;
const DEBRID_KEY = "dk-5e1b7c9a3f2d8046";
const READS = ["apiVersion", "info", "listContainers", "inspect", "listVolumes"];

function box(svc: Service): ContainerSummary {
  const spec = containerSpec(svc, specHash(svc));
  return {
    Id: `id-${svc.id}`,
    Names: [`/${spec.name}`],
    Image: spec.image,
    State: "running",
    Status: "Up 2 hours",
    Labels: spec.labels,
    Created: Math.floor((NOW - 120 * MIN) / 1000),
    Ports: [],
  };
}

/** A data dir after a first Apply; `more` goes into loge.yaml. */
function setup(more: Record<string, unknown> = {}, plugins = ["core", "downloads", "streaming"]) {
  const dir = mkdtempSync(join(tmpdir(), "loge-diagnose-"));
  mkdirSync(join(dir, "secrets"), { mode: 0o700 });
  writeFileSync(join(dir, "secrets", "debrid.key"), `${DEBRID_KEY}\n`);
  const yaml = {
    version: 1,
    storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
    mode: "hybrid",
    plugins,
    sources: {
      debrid: { provider: "example", keyFile: join(dir, "secrets", "debrid.key") },
      indexers: ["example-indexer"],
      streamAddons: ["example-addon"],
    },
    ...more,
  };
  writeFileSync(join(dir, "loge.yaml"), stringify(yaml));
  const config = loadConfig(join(dir, "loge.yaml"));
  const store = new Store(dir);
  const wanted = services(config, new Secrets(store, config));
  return { dir, store, config, wanted, containers: wanted.map(box) };
}

function fakeDocker(containers: ContainerSummary[], volumes?: string[]) {
  const calls: string[] = [];
  const impl: Record<string, unknown> = {
    apiVersion: async () => "1.47",
    info: async () => ({ ServerVersion: "28.3.1", DockerRootDir: "/var/lib/docker" }),
    listContainers: async () => containers,
    inspect: async () => undefined,
    ...(volumes ? { listVolumes: async () => volumes.map((Name) => ({ Name, Labels: { "loge.nas": "true" } })) } : {}),
  };
  const docker = new Proxy(impl, {
    get(target, key) {
      calls.push(String(key));
      return target[String(key)];
    },
  }) as unknown as Docker;
  return { docker, calls };
}

const opts = (containers: ContainerSummary[], over: DoctorOpts = {}): DoctorOpts => ({
  docker: fakeDocker(containers).docker,
  now: NOW,
  health: async () => true,
  where: "network",
  freeBytes: () => 50 * 2 ** 30,
  ...over,
});
const find = (checks: DoctorCheck[], name: string) => checks.find((c) => c.name === name);
const failed = (checks: DoctorCheck[]) => checks.filter((c) => !c.ok).map((c) => c.name);

const lastRun = (over: Partial<RunSummary> = {}): RunSummary => ({
  kind: "apply",
  at: new Date(NOW - 30 * MIN).toISOString(),
  seconds: 42,
  failed: 0,
  changed: 0,
  results: [
    { service: "storage", step: "folders", status: "ok", detail: "folders ready" },
    { service: "jellyfin", step: "container", status: "ok", detail: "unchanged" },
  ],
  ...over,
});

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      const s = statSync(p);
      if (s.isDirectory()) walk(p);
      else out[p] = `${s.mode} ${s.mtimeMs} ${readFileSync(p, "base64")}`;
    }
  };
  walk(dir);
  return out;
}

describe("Loge Doctor in the panel", () => {
  it("gives every check an area, reads only, and lists the same checks as the command line", async () => {
    const s = setup();
    s.store.set("panel.lastRun", lastRun());
    const before = snapshot(s.dir);
    const fake = fakeDocker(s.containers);
    const d = await diagnose(s.dir, opts(s.containers, { docker: fake.docker }));
    expect(failed(d.checks)).toEqual([]);
    const areas = AREAS.map((a) => a.id) as string[];
    for (const c of d.checks) expect(areas, c.name).toContain(c.area);
    // the command line shows the same checks, without the panel's fields
    const cli = await doctor(s.dir, opts(s.containers));
    expect(cli).toEqual(d.checks.map(({ name, ok, detail }) => ({ name, ok, detail })));
    expect(d.at).toBe("2026-12-21T12:00:00.000Z");
    expect(d.report).toMatch(/^Loge support report\nLoge \S+, 2026-12-21 12:00 UTC: all \d+ checks ok\n/);
    expect(snapshot(s.dir)).toEqual(before);
    expect([...new Set(fake.calls)].filter((c) => !READS.includes(c))).toEqual([]);
  });

  it("covers services, storage, sources, accounts and the playback test", async () => {
    const s = setup();
    s.store.set("panel.lastRun", lastRun());
    const d = await diagnose(s.dir, opts(s.containers));
    expect(find(d.checks, "Storage")).toMatchObject({ area: "storage", ok: true });
    expect(find(d.checks, "Storage")?.detail).toMatch(/^media \/srv\/media, downloads \/srv\/media\/downloads/);
    expect(find(d.checks, "Sources")).toEqual({
      name: "Sources",
      area: "sources",
      ok: true,
      detail: "1 indexers, 1 stream add-ons, a debrid account",
    });
    expect(find(d.checks, "Login for apps")).toMatchObject({ area: "accounts", ok: true });
    expect(find(d.checks, "Data folder")?.area).toBe("permissions");
    expect(find(d.checks, "Service jellyfin")?.area).toBe("services");
    expect(find(d.checks, "Job debrid-account")).toMatchObject({
      area: "accounts",
      unknown: true,
      fix: { kind: "job", job: "debrid-account" },
    });
    // an Apply came last: the playback test is open, the final test is offered
    expect(find(d.checks, "Playback test")).toMatchObject({
      area: "playback",
      ok: true,
      unknown: true,
      fix: { kind: "test" },
    });
  });

  it("suggests Apply for a missing or outdated container, a restart for a stopped or silent one", async () => {
    const s = setup();
    const by = (id: string) => s.containers.find((c) => c.Id === `id-${id}`) as ContainerSummary;
    by("sonarr").Labels = { ...by("sonarr").Labels, "loge.spec-hash": "old" };
    by("prowlarr").State = "exited";
    const d = await diagnose(
      s.dir,
      opts(
        s.containers.filter((c) => c.Id !== "id-radarr"),
        { health: async (url) => !url.startsWith("http://jellyfin:") },
      ),
    );
    expect(find(d.checks, "Service radarr")?.fix).toEqual({ kind: "apply" });
    expect(find(d.checks, "Service sonarr")?.fix).toEqual({ kind: "apply" });
    expect(find(d.checks, "Service prowlarr")?.fix).toEqual({ kind: "restart", service: "prowlarr" });
    expect(find(d.checks, "Service jellyfin")?.fix).toEqual({ kind: "restart", service: "jellyfin" });
    expect(find(d.checks, "Service aiostreams")?.fix).toBeUndefined();
    expect(d.report).toContain("panel offers: Restart Download search (Prowlarr)");
  });

  it("never offers to start or restart a container the user adopted", async () => {
    const s = setup({ adopt: { jellyfin: { container: "family-media-box" } } });
    const own: ContainerSummary = {
      Id: "own",
      Names: ["/family-media-box"],
      Image: "jellyfin/jellyfin:10.10",
      State: "exited",
      Status: "Exited (0) 1 hour ago",
      Labels: {},
      Created: 0,
      Ports: [],
    };
    const d = await diagnose(s.dir, opts([...s.containers.filter((c) => !c.Names.includes("/loge-jellyfin")), own]));
    const c = find(d.checks, "Adopted jellyfin");
    expect(c).toMatchObject({ area: "services", ok: false, fix: { kind: "page", to: "/adopt" } });
    expect(c?.detail).toContain("Loge never starts it");
    expect(d.checks.some((x) => x.fix?.kind === "restart" && x.fix.service === "jellyfin")).toBe(false);
    // the user's container name is theirs: the report replaces it
    expect(d.report).not.toContain("family-media-box");
    expect(d.report).toContain("<your jellyfin container>");
  });

  it("puts a failed write test under Permissions with the Storage page as the fix, once", async () => {
    const s = setup();
    s.store.set(
      "panel.lastRun",
      lastRun({
        failed: 1,
        results: [
          {
            service: "storage",
            step: "write test",
            status: "failed",
            detail: "uid 1000:1000 cannot write in /media/downloads (owner 0:0, mode 755)",
          },
        ],
      }),
    );
    const d = await diagnose(s.dir, opts(s.containers));
    expect(failed(d.checks)).toEqual(["Storage", "Last run"]);
    expect(find(d.checks, "Storage")).toMatchObject({ area: "permissions", fix: { kind: "page", to: "/storage" } });
    expect(find(d.checks, "Storage")?.detail).toContain("failed at write test: uid 1000:1000 cannot write");
    expect(find(d.checks, "Last run")?.fix).toEqual({ kind: "apply" });

    // a mount that fails is a storage problem, not a permission one
    s.store.set(
      "panel.lastRun",
      lastRun({
        failed: 1,
        results: [{ service: "storage", step: "write test", status: "failed", detail: "mount error: host is down" }],
      }),
    );
    expect(find((await diagnose(s.dir, opts(s.containers))).checks, "Storage")?.area).toBe("storage");
  });

  it("says when the storage was never written to, and when a NAS volume has gone", async () => {
    const fresh = setup();
    expect(find((await diagnose(fresh.dir, opts(fresh.containers))).checks, "Storage")).toMatchObject({
      ok: true,
      unknown: true,
      fix: { kind: "page", to: "/storage" },
    });

    const s = setup({
      storage: {
        media: "/loge",
        downloads: "/loge/downloads",
        nas: { type: "nfs", server: "nas.home.example", export: "/volume1/family", version: "4.1" },
      },
    });
    s.store.set("panel.lastRun", lastRun());
    const [vol] = nasVolumesFor(s.config);
    const there = await diagnose(
      s.dir,
      opts(s.containers, { docker: fakeDocker(s.containers, [vol?.name ?? ""]).docker }),
    );
    expect(find(there.checks, "Storage")?.ok).toBe(true);
    const gone = fakeDocker(s.containers, []);
    const d = await diagnose(s.dir, opts(s.containers, { docker: gone.docker }));
    expect(find(d.checks, "Storage")).toMatchObject({ ok: false, area: "storage", fix: { kind: "apply" } });
    expect(find(d.checks, "Storage")?.detail).toContain(`(${vol?.name}) is missing: Apply creates it`);
    expect([...new Set(gone.calls)].filter((c) => !READS.includes(c))).toEqual([]);
    // the NAS's name and export are private
    expect(d.report).not.toContain("nas.home.example");
    expect(d.report).not.toContain("/volume1/family");
    expect(d.report).toContain("NFS <nas>:<export>");
  });

  it("says which sources there are, by count only, and calls none of them wrong", async () => {
    const none = setup({ sources: { indexers: [], streamAddons: [] } });
    const d = await diagnose(none.dir, opts(none.containers));
    expect(find(d.checks, "Sources")).toMatchObject({ ok: true });
    expect(find(d.checks, "Sources")?.detail).toBe(
      "no stream add-on is picked, so nothing streams; no indexer is picked, so downloads and requests find nothing. Set up: 0 indexers, 0 stream add-ons, no debrid account. You can add one on Sources",
    );
    expect(find(d.checks, "Playback test")).toMatchObject({ ok: true });
    expect(find(d.checks, "Playback test")?.detail).toMatch(/no stream add-on/);

    // with the user's own Sonarr and Radarr the indexers are theirs; a key file that has gone is named
    const own = setup({
      adopt: {
        jellyfin: { container: "my-jellyfin" },
        sonarr: { container: "my-sonarr" },
        radarr: { container: "my-radarr" },
      },
      sources: { debrid: { provider: "example", keyFile: "/nowhere/debrid.key" }, streamAddons: ["example-addon"] },
    });
    const o = find((await diagnose(own.dir, opts(own.containers))).checks, "Sources");
    expect(o?.detail).toBe(
      "the debrid account's key file is missing: enter the key again. Set up: indexers in your own Sonarr or Radarr, 1 stream add-ons, a debrid account",
    );

    const files = setup({ mode: "download", sources: { indexers: [], streamAddons: [] } }, ["core", "downloads"]);
    const f = find((await diagnose(files.dir, opts(files.containers))).checks, "Sources");
    expect(f).toMatchObject({ ok: true });
    expect(f?.detail).toMatch(/no indexer.*find nothing/);

    // no films or series: nothing to find
    const books = setup({ content: [] }, ["core"]);
    expect(find((await diagnose(books.dir, opts(books.containers))).checks, "Sources")).toBeUndefined();
  });

  it("flags the old shared password until Apply gives the services their own login", async () => {
    const s = setup();
    writeFileSync(join(s.dir, "secrets", "admin.pass"), "the-old-shared-password\n");
    const d = await diagnose(s.dir, opts(s.containers));
    expect(find(d.checks, "Login for apps")).toMatchObject({ ok: false, area: "accounts", fix: { kind: "apply" } });
    expect(JSON.stringify(d)).not.toContain("the-old-shared-password");
  });

  it("reports the final test's playback probe, and offers the test again after a failure", async () => {
    const s = setup();
    const test = (ok: boolean) =>
      lastRun({
        kind: "test",
        failed: ok ? 0 : 1,
        checks: [{ name: "probe title plays", ok, detail: ok ? "played 3 s" : "no stream found" }],
      });
    s.store.set("panel.lastRun", test(true));
    expect(find((await diagnose(s.dir, opts(s.containers))).checks, "Playback test")).toMatchObject({
      ok: true,
      detail: "a title played in the final test on 2026-12-21 11:30 UTC (30 min ago): played 3 s",
    });
    s.store.set("panel.lastRun", test(false));
    const d = await diagnose(s.dir, opts(s.containers));
    expect(find(d.checks, "Playback test")).toMatchObject({ ok: false, fix: { kind: "test" } });
    expect(find(d.checks, "Last run")?.fix).toEqual({ kind: "test" });
    expect(d.checks.some((c) => c.name === "Last run: probe title plays")).toBe(false);

    const off = setup({}, ["core", "downloads"]);
    expect(find((await diagnose(off.dir, opts(off.containers))).checks, "Playback test")).toMatchObject({
      ok: true,
      detail: "streaming is off: the final test only checks the services, it plays nothing",
    });
  });

  it("follows the system on a second run: a fixed problem is gone, an unreachable Docker comes back", async () => {
    const s = setup();
    s.store.set("panel.lastRun", lastRun());
    const prowlarr = s.containers.find((c) => c.Id === "id-prowlarr") as ContainerSummary;
    prowlarr.State = "exited";
    expect(failed((await diagnose(s.dir, opts(s.containers))).checks)).toEqual(["Service prowlarr"]);
    prowlarr.State = "running";
    expect(failed((await diagnose(s.dir, opts(s.containers))).checks)).toEqual([]);

    const down = {
      apiVersion: async () => {
        throw Object.assign(new Error("connect EACCES /var/run/docker.sock"), { code: "EACCES" });
      },
    } as unknown as Docker;
    const d = await diagnose(s.dir, opts([], { docker: down }));
    expect(find(d.checks, "Docker")).toMatchObject({ ok: false, area: "permissions" });
    expect(failed(d.checks)).toEqual(["Docker", "Services"]);
    expect(failed((await diagnose(s.dir, opts(s.containers))).checks)).toEqual([]);
  });

  it("leaves keys, passwords and private names out of the support report", async () => {
    const s = setup({
      admin: { user: "dora" },
      access: {
        mode: "domain",
        domain: "media.family.example",
        email: "dora@family.example",
        remote: ["10.20.30.0/24"],
      },
      storage: {
        media: "/home/dora/media",
        downloads: "/home/dora/media/downloads",
        nas: {
          type: "smb",
          server: "192.168.44.7",
          share: "FamilyShare",
          user: "dora-nas",
          passwordFile: "/data/secrets/nas.pass",
          version: "3.0",
        },
      },
    });
    s.store.set(
      "panel.lastRun",
      lastRun({
        failed: 1,
        results: [
          { service: "storage", step: "folders", status: "ok" },
          {
            service: "radarr",
            step: "indexers",
            status: "failed",
            detail: `example-indexer at https://dora:hunter22@tracker.invalid/api?apikey=${DEBRID_KEY} failed from 10.20.30.40, fd12:3456:789a::1 and dora-pc.tail1234.ts.net`,
          },
        ],
      }),
    );
    const d = await diagnose(s.dir, opts(s.containers));
    for (const secret of [
      DEBRID_KEY,
      "hunter22",
      "192.168.44.7",
      "FamilyShare",
      "dora-nas",
      "media.family.example",
      "dora@family.example",
      "10.20.30",
      "fd12:3456",
      "tail1234",
      "/home/dora",
      "example-indexer",
      "example-addon",
      "dora",
    ])
      expect(d.report, secret).not.toContain(secret);
    expect(d.report).toContain("SMB //<nas>/<share>");
    expect(d.report).toContain("/home/<user>/media");
    expect(d.report).toContain("<indexer> at https://***@tracker.invalid/");
    expect(d.report).toContain("from <ip>, <ip> and <tailnet name>");
    // what support needs stays: service names, the loopback address, image tags
    expect(d.report).toContain("Service jellyfin");
    expect(d.report).toMatch(/## Services\n/);
  });

  const household = (detail: string) =>
    lastRun({ failed: 1, results: [{ service: "jellyfin", step: "household profiles", status: "failed", detail }] });

  it("replaces the profiles and the private folders", async () => {
    const s = setup({
      storage: { media: "/srv/dora/media", downloads: "/mnt/smith-family/downloads" },
      profiles: [
        { id: "miamiamia", name: "Mia" },
        { id: "jojojojo", name: "Jo" },
        { id: "annannann", name: "An" },
        { id: "xxxxxxxx", name: "X" },
      ],
    });
    s.store.set("panel.lastRun", household("Mia added, Jo added; no answer from /srv/dora/media/movies, an error"));
    const d = await diagnose(s.dir, opts(s.containers));
    expect(d.report).toContain("<profile> added, <profile> added; no answer from /srv/<folder>/media/movies, an error");
    expect(d.report).toContain("media /srv/<folder>/media, downloads /mnt/<folder>/downloads, as uid 1000:1000");
    expect(d.report).toContain("media /srv/<folder>/media, downloads /mnt/<folder>/downloads, written as");
    expect(d.report).toMatch(/profiles, private folders.* are replaced by placeholders\.$/);
    expect(d.report).toContain("root dir /var/lib/docker");
    for (const name of [/\bMia\b/, /\bJo\b/, /dora/, /smith/]) expect(d.report).not.toMatch(name);
    // the page itself, for the admin, keeps the names
    expect(find(d.checks, "Last run: jellyfin / household profiles")?.detail).toContain("Mia added");
  });

  it("keeps common folders readable", async () => {
    for (const [media, want] of [
      ["/data/media", "/data/media"],
      ["/volume1/Media", "/volume1/Media"],
      ["/var/loge/media", "/var/loge/media"],
      ["/home/dora/kids films", "/home/<user>/<folder>"],
      ["/srv/media/dora", "/srv/media/<folder>"],
    ] as const) {
      const s = setup({ storage: { media, downloads: "/data/downloads" } });
      const { report } = await diagnose(s.dir, opts(s.containers));
      expect(report, media).toContain(`: media ${want}, downloads /data/downloads, as uid`);
    }
  });

  it("knows names and folders of a run from before loge.yaml changed, and of a loge.yaml that is not valid", async () => {
    const s = setup({ profiles: [{ id: "miamiamia", name: "Emilia" }] });
    s.store.set(
      "panel.lastRun",
      household("Jellyfin already has a user li that Loge did not make: pick another name for Li"),
    );
    expect((await diagnose(s.dir, opts(s.containers))).report).toContain(
      "already has a user <profile> that Loge did not make: pick another name for <profile>",
    );
    s.store.set("panel.lastRun", household("Seerr did not take Mia over from Jellyfin"));
    expect((await diagnose(s.dir, opts(s.containers))).report).toContain("Seerr did not take <profile> over");
    s.store.set(
      "panel.lastRun",
      lastRun({
        failed: 1,
        results: [
          {
            service: "storage",
            step: "folders",
            status: "failed",
            detail: "The folder /srv/dora/media does not exist (inside a shared folder such as /volume1/Media)",
          },
        ],
      }),
    );
    expect((await diagnose(s.dir, opts(s.containers))).report).toContain(
      "The folder /srv/<folder>/media does not exist (inside a shared folder such as /volume1/Media)",
    );

    const yaml = { ...s.config, profiles: ["miamiamia", "miamiami2"].map((id) => ({ id, name: "Mia" })) };
    writeFileSync(join(s.dir, "loge.yaml"), stringify(yaml));
    const d = await diagnose(s.dir, opts(s.containers));
    expect(find(d.checks, "loge.yaml")?.detail).toContain("Mia is there twice");
    expect(d.report).toContain("<profile> is there twice");
    expect(d.report).not.toContain("Mia");
  });

  it("keeps loopback addresses, times, versions and image tags in sanitized text", () => {
    const kept =
      "http://127.0.0.1:8096 at 12:00:30, image lscr.io/x/radarr:5.1, jellyfin:10.10.3.1, ::1, 0.0.0.0, sha256:ab12";
    expect(sanitize(kept, [])).toBe(kept);
    expect(sanitize("Dora's NAS dora-nas", [["dora-nas", "<nas>"]])).toBe("Dora's NAS <nas>");
  });

  it("replaces every form of address and login it knows by its shape", () => {
    const cases: [string, string][] = [
      ["from 2001:db8::8a2e:370:7334 and fe80::1%eth0.", "from <ip> and <ip>."],
      ["peer fd00:1:2:3:4:5:6:7 or ::ffff:10.1.2.3", "peer <ip> or <ip>"],
      ["at 10.20.30.40.", "at <ip>."],
      ["https://tok3n@git.invalid/x and //u:p@h", "https://***@git.invalid/x and //***@h"],
      ["mail bob@corp.example", "mail <email>"],
      ["storage.lan, media.home.arpa and tv.fritz.box", "<hostname>, <hostname> and <hostname>"],
      ["C:\\Users\\dora\\loge and /Users/dora/x", "C:\\Users\\<user>\\loge and /Users/<user>/x"],
    ];
    for (const [text, want] of cases) expect(sanitize(text, [])).toBe(want);
    // the e-mail address goes as a whole, also when its user or domain is a term of its own
    expect(sanitize("to dora@family.example", [["family.example", "<domain>"]])).toBe("to <email>");
  });

  it("names other containers and short shares by placeholder, but keeps generic names readable", async () => {
    const s = setup({
      adopt: { jellyfin: { container: "jellyfin" } },
      storage: {
        media: "/",
        downloads: "/downloads",
        nas: { type: "smb", server: "store-07", share: "tv", user: "", version: "3.0" },
      },
    });
    s.store.set("panel.lastRun", lastRun());
    const own: ContainerSummary = {
      Id: "own",
      Names: ["/jellyfin"],
      Image: "jellyfin/jellyfin:10.10",
      State: "running",
      Status: "Up",
      Labels: {},
      Created: 0,
      Ports: [],
    };
    const d = await diagnose(s.dir, opts([...s.containers.filter((c) => !c.Names.includes("/loge-jellyfin")), own]));
    expect(d.report).not.toContain("store-07");
    expect(d.report).toContain("SMB //<nas>/<share>");
    // a container called after its kind is not a private name: the image stays readable
    expect(d.report).toContain("jellyfin (jellyfin/jellyfin:10.10)");

    // a container of someone else's that holds a port Loge needs (since UX4 Caddy publishes 8096)
    const p = setup();
    const theirs: ContainerSummary = {
      Id: "theirs",
      Names: ["/kids-room-media"],
      Image: "example/media:1",
      State: "running",
      Status: "Up",
      Labels: {},
      Created: 0,
      Ports: [{ PrivatePort: 8096, PublicPort: 8096, Type: "tcp" }],
    };
    const ports = await diagnose(p.dir, opts([...p.containers.filter((c) => c.Id !== "id-caddy"), theirs]));
    expect(find(ports.checks, "Ports")?.detail).toContain('published by container "kids-room-media"');
    expect(ports.report).not.toContain("kids-room-media");
    expect(ports.report).toContain('is published by container "<other container>"');
  });
});
