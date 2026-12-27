// A media folder whose disk is not mounted: a test says that a folder was not there and leaves nothing behind, Apply
// makes nothing in the empty stand-in and stops, and the reasons not to stop. The helper's scripts run in a real shell
// on a temporary folder that plays the host.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Config, parseConfig } from "../src/config.ts";
import type { Ctx } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { prepareStorage, reopenStorage } from "../src/reconcile.ts";
import { Store } from "../src/secrets.ts";
import { absentWarning, checkStorage, FOLDERS_KEY, nasVolumesFor, storageGone } from "../src/storage.ts";

function host() {
  const dir = mkdtempSync(join(tmpdir(), "loge-storage-gone-"));
  const root = join(dir, "host");
  mkdirSync(join(root, "mnt"), { recursive: true });
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // only root may hand folders over; and a folder nobody handed over is root's
  writeFileSync(join(bin, "chown"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(bin, "stat"), "#!/bin/sh\necho 0\n");
  for (const f of ["chown", "stat"]) chmodSync(join(bin, f), 0o755);
  const at = (p: string) => join(root, p);
  const blind = new Set<string>();
  const restarted: string[] = [];
  const docker = {
    hasImage: async () => true,
    onSynology: async () => false,
    info: async () => ({}),
    exec: async (id: string) => ({ code: 0, output: blind.has(id) ? "EMPTY\n" : "" }),
    restart: async (id: string) => {
      restarted.push(id);
      blind.delete(id);
    },
    runOnce: async (
      _img: string,
      cmd: string[],
      mounts: string[],
      _net?: string,
      _user?: string,
      _ms?: number,
      o: { mustExist?: boolean } = {},
    ) => {
      let script = cmd[2] ?? "";
      for (const m of mounts) {
        const [source = "", target = ""] = m.split(":");
        if (o.mustExist && !existsSync(at(source)))
          throw new Error(`invalid mount config for type "bind": bind source path does not exist: ${source}`);
        mkdirSync(at(source), { recursive: true });
        script = script.replaceAll(`'${target}`, `'${at(source)}`);
        script = script.replaceAll(`'HAVE ${target}`, `'HAVE ${at(source)}`);
      }
      const r = spawnSync("sh", ["-c", script], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        encoding: "utf8",
      });
      let output = `${r.stdout}${r.stderr}`;
      for (const m of mounts) output = output.replaceAll(at(m.split(":")[0] ?? ""), m.split(":")[1] ?? "");
      return { code: r.status ?? 1, output };
    },
  } as unknown as Docker;
  const store = new Store(mkdtempSync(join(tmpdir(), "loge-storage-gone-data-")));
  const apply = (c: Config) => prepareStorage({ docker, config: c, store, log: () => {} } as unknown as Ctx);
  return { docker, at, store, apply, blind, restarted };
}

const conf = (media = "/mnt/disk/Media", downloads = `${media}/downloads`, more = {}) =>
  parseConfig({ version: 1, storage: { media, downloads }, plugins: ["core", "downloads"], ...more });
const film = (h: ReturnType<typeof host>, media = "/mnt/disk/Media") =>
  writeFileSync(join(h.at(media), "Movies", "Fixture Film (1999).mkv"), "x");

describe.skipIf(process.platform === "win32")("a storage test", () => {
  it("says that the folder was not there, and leaves nothing behind", async () => {
    const h = host();
    const r = await checkStorage(h.docker, conf("/mnt/dsik/Media"), undefined, { tidy: true });
    expect(r.ok).toBe(true);
    expect(r.absent).toEqual(["/mnt/dsik/Media"]);
    expect(absentWarning(r)).toMatch(/^\/mnt\/dsik\/Media is not there yet; Apply makes it, empty\. .*spelling/);
    expect(readdirSync(h.at("/mnt"))).toEqual([]);
  });

  it("removes only what it made itself, and only while it is empty", async () => {
    const h = host();
    mkdirSync(h.at("/mnt/disk/Media/TV"), { recursive: true }); // empty, but not from this test
    const run = h.docker.runOnce.bind(h.docker);
    h.docker.runOnce = async (...a) => {
      if (a[1][2]?.startsWith("rmdir")) writeFileSync(h.at("/mnt/disk/Media/downloads/somebody-was-quicker"), "x");
      return run(...a);
    };
    const r = await checkStorage(h.docker, conf(), undefined, { tidy: true });
    expect(r.absent).toBeUndefined();
    expect(absentWarning(r)).toBeUndefined();
    expect(readdirSync(h.at("/mnt/disk/Media")).sort()).toEqual(["TV", "downloads"]);
    expect(readdirSync(h.at("/mnt/disk/Media/downloads"))).toEqual(["somebody-was-quicker"]);
  });

  it("leaves an empty folder that was there where the services' user may not look", async () => {
    const h = host();
    mkdirSync(h.at("/mnt/disk/Media/Movies"), { recursive: true });
    const run = h.docker.runOnce.bind(h.docker);
    h.docker.runOnce = async (...a) => (a[1][2]?.includes("SEEN") ? { code: 4, output: "" } : run(...a));
    await checkStorage(h.docker, conf(), undefined, { tidy: true });
    expect(readdirSync(h.at("/mnt/disk/Media"))).toEqual(["Movies"]);
  });

  it("leaves the folders without the run lock, as an Apply may have found them", async () => {
    const h = host();
    await checkStorage(h.docker, conf());
    expect(existsSync(h.at("/mnt/disk/Media/Movies"))).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("Apply", () => {
  for (const [what, take] of [
    ["is not there", (h: ReturnType<typeof host>) => renameSync(h.at("/mnt/disk"), h.at("/mnt/elsewhere"))],
    [
      "is an empty one that Docker made",
      (h: ReturnType<typeof host>) => {
        renameSync(h.at("/mnt/disk"), h.at("/mnt/elsewhere"));
        mkdirSync(h.at("/mnt/disk/Media"), { recursive: true });
      },
    ],
  ] as const)
    it(`stops and makes nothing when the media folder of the last one ${what}`, async () => {
      const h = host();
      expect(await h.apply(conf())).toMatchObject({ status: "ok" });
      film(h);
      expect(await h.apply(conf())).toMatchObject({ status: "ok" });
      take(h);
      const before = readdirSync(h.at("/mnt"), { recursive: true }).sort();
      for (let i = 0; i < 2; i++)
        expect(await h.apply(conf())).toMatchObject({
          status: "failed",
          step: "media folder",
          detail: expect.stringMatching(
            /^\/mnt\/disk\/Media has lost the folders of the last Apply \(Movies, TV\)\. Mount/,
          ),
        });
      expect(readdirSync(h.at("/mnt"), { recursive: true }).sort()).toEqual(before);
      expect(await storageGone(h.docker, conf(), h.store.get(FOLDERS_KEY))).toMatch(/has lost the folders/);
      // a test of the saved folder says the same
      const known = h.store.get(FOLDERS_KEY);
      expect(await checkStorage(h.docker, conf(), undefined, { known, tidy: true })).toMatchObject({ ok: false });
      // mounted again
      rmSync(h.at("/mnt/disk"), { recursive: true, force: true });
      renameSync(h.at("/mnt/elsewhere"), h.at("/mnt/disk"));
      expect(await storageGone(h.docker, conf(), known)).toBeUndefined();
      expect(await h.apply(conf())).toMatchObject({ status: "ok", detail: expect.not.stringContaining("warning") });
    });

  it("goes on after an update, a move and with another folder", async () => {
    const h = host();
    // nothing in state.json: from before this check, or imported on a new server
    expect(await h.apply(conf())).toMatchObject({ status: "ok" });
    expect(await h.apply(conf("/mnt/new"))).toMatchObject({ status: "ok" });
    expect(h.store.get(FOLDERS_KEY)).toMatchObject({ media: "/mnt/new" });
  });

  it("goes on when one library is deleted, when there is another one now, and when a deleted one is made again", async () => {
    const h = host();
    await h.apply(conf());
    rmSync(h.at("/mnt/disk/Media/TV"), { recursive: true });
    rmSync(h.at("/mnt/disk/Media/downloads"), { recursive: true });
    expect(await h.apply(conf())).toMatchObject({ status: "ok" });
    const films = conf(undefined, undefined, { content: ["movies"] });
    expect(await h.apply(films)).toMatchObject({ status: "ok" });
    expect(await h.apply(conf(undefined, undefined, { content: ["series"] }))).toMatchObject({ status: "ok" });
    rmSync(h.at("/mnt/disk/Media"), { recursive: true });
    const r = await h.apply(films);
    expect(r).toMatchObject({ status: "failed" });
    const say = /make the folder (\S+) yourself/.exec(r.detail ?? "")?.[1] ?? "";
    mkdirSync(h.at(say), { recursive: true });
    expect(await h.apply(films)).toMatchObject({ status: "ok" });
  });

  it("asks once about a library that has lost all its files", async () => {
    const h = host();
    await h.apply(conf());
    film(h);
    await h.apply(conf());
    rmSync(join(h.at("/mnt/disk/Media"), "Movies", "Fixture Film (1999).mkv"));
    expect((await h.apply(conf())).detail).toMatch(/^warning: there are no files in \/mnt\/disk\/Media any more/);
    expect((await h.apply(conf())).detail).not.toMatch(/warning/);
  });

  it("stops for a downloads folder of its own only when that is Docker's empty one", async () => {
    const h = host();
    const c = conf("/mnt/disk/Media", "/mnt/fast/dl");
    await h.apply(c);
    for (const d of readdirSync(h.at("/mnt/fast/dl"))) rmSync(h.at(`/mnt/fast/dl/${d}`), { recursive: true });
    writeFileSync(h.at("/mnt/fast/dl/left.part"), "x");
    expect(await h.apply(c)).toMatchObject({ status: "ok" }); // cleared, not gone
    rmSync(h.at("/mnt/fast"), { recursive: true });
    expect(await h.apply(c)).toMatchObject({
      status: "failed",
      detail: expect.stringMatching(/^\/mnt\/fast\/dl is empty since the last Apply\. Mount/),
    });
    expect(existsSync(h.at("/mnt/fast"))).toBe(false);
  });

  it("a share is told apart by its name, not by its password", async () => {
    const nas = { type: "smb", server: "nas", share: "Media", user: "u" };
    const known = { media: "//nas/Media/loge", own: ["/media/Movies"], files: true };
    const c = conf("/loge", "/loge/downloads", { storage: { nas, media: "/loge", downloads: "/loge/downloads" } });
    const volumes = nasVolumesFor(c).map((v) => ({ Name: v.name }));
    let runs = 0;
    const look = (code: number, output: string, listed = volumes) =>
      storageGone(
        {
          hasImage: async () => true,
          listVolumes: async () => listed,
          runOnce: async () => {
            runs++;
            return { code, output };
          },
        } as unknown as Docker,
        c,
        known,
      );
    expect(await look(0, "SEEN\n")).toMatch(/make the folder \/\/nas\/Media\/loge\/Movies yourself/);
    expect(await look(0, "HAVE /media/Movies\nSEEN\n")).toBeUndefined();
    // no right to look, or a helper that was stopped half way: no answer is not "gone"
    expect(await look(4, "")).toBeUndefined();
    expect(await look(137, "")).toBeUndefined();
    // Docker would make a missing volume, on this host
    runs = 0;
    expect(await look(0, "SEEN\n", [])).toBeUndefined();
    expect(runs).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)(
    "goes on where the services' user may list the folder and not enter it",
    async () => {
      const h = host();
      await h.apply(conf());
      chmodSync(h.at("/mnt/disk/Media"), 0o444);
      const why = await storageGone(h.docker, conf(), h.store.get(FOLDERS_KEY));
      chmodSync(h.at("/mnt/disk/Media"), 0o755);
      expect(why).toBeUndefined();
    },
  );

  it("a share's folder made before the other one was refused goes again after a test", async () => {
    const nas = { type: "smb", server: "nas", share: "Media", user: "u" };
    const c = conf("/a", "/b", { storage: { nas, media: "/a", downloads: "/b" } });
    const removed: string[][] = [];
    const docker = {
      hasImage: async () => true,
      ensureVolume: async () => "created",
      removeVolume: async () => true,
      runOnce: async (_i: string, cmd: string[], mounts: string[]) => {
        if (!mounts[0]?.endsWith(":/nas")) throw new Error("failed to mount local volume: no such file or directory");
        if (cmd[2]?.includes("rmdir")) removed.push(cmd.slice(4));
        else return { code: 3, output: "NEW /nas/a\nNEW /nas/b\nmkdir: /nas/b: Permission denied\n" };
        return { code: 0, output: "" };
      },
    } as unknown as Docker;
    const r = await checkStorage(docker, c, undefined, { tidy: true });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/cannot create .* Permission denied$/) });
    expect(removed).toEqual([["/nas/a", "/nas/b"]]);
  });

  it("starts containers again that see an empty folder since before the disk was mounted", async () => {
    const h = host();
    h.blind.add("jellyfin");
    h.blind.add("tv");
    const ids = new Map(["jellyfin", "radarr", "tv"].map((id) => [id, id]));
    const restart = h.docker.restart.bind(h.docker);
    h.docker.restart = async (id: string) => {
      if (id === "tv") throw new Error("no");
      return restart(id);
    };
    const ctx = { docker: h.docker, config: conf(), store: h.store, log: () => {} } as unknown as Ctx;
    expect(await reopenStorage(ctx, ids)).toMatchObject([
      { service: "jellyfin", status: "done" },
      { service: "tv", status: "failed" }, // the rest of the Apply goes on
    ]);
    ids.delete("tv");
    expect(await reopenStorage(ctx, ids)).toEqual([]);
    expect(h.restarted).toEqual(["jellyfin"]);
  });
});
