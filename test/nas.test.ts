// UX2 storage dialogs: SMB share listing, NFS exports over RPC, the mount probe, and the saved-password rule.
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type Config, parseConfig } from "../src/config.ts";
import type { Docker } from "../src/docker.ts";
import {
  type Exec,
  listNas,
  nfsExports,
  parseShares,
  rpcCall,
  SERVER_RE,
  SMB_VERSIONS,
  smbError,
  smbShares,
} from "../src/nas.ts";
import { createApp } from "../src/panel/server.ts";

describe("SMB shares", () => {
  it("reads smbclient's grepable list and leaves out hidden shares and printers", () => {
    const out = [
      "Disk|media|Films and series",
      "Disk|homes|",
      "IPC|IPC$|IPC Service (Samba)",
      "Disk|print$|Printer Drivers",
      "Printer|laser|",
      "Disk|backup|a|b",
      "SMB1 disabled -- no workgroup available",
    ].join("\n");
    expect(parseShares(out)).toEqual([
      { name: "backup", comment: "a|b" },
      { name: "homes", comment: "" },
      { name: "media", comment: "Films and series" },
    ]);
  });

  it("says what an NT_STATUS means", () => {
    expect(smbError("session setup failed: NT_STATUS_LOGON_FAILURE", "nas")).toMatch(/user name or password/);
    expect(smbError("do_connect: Connection to nas failed (Error NT_STATUS_CONNECTION_REFUSED)", "nas")).toMatch(/445/);
    expect(smbError("Connection to nas failed (Error NT_STATUS_IO_TIMEOUT)", "nas")).toMatch(/not reachable/);
    expect(smbError("Connection to nas.lan failed (Error NT_STATUS_UNSUCCESSFUL)", "nas.lan")).toMatch(/Cannot find/);
  });

  it("hands the password over in a 0600 file that is gone afterwards, never as an argument", async () => {
    let seen: { args: string[]; auth: string; mode: number } | undefined;
    const exec: Exec = async (_cmd, args) => {
      const file = args.find((a) => a.startsWith("--authentication-file="))?.split("=")[1] ?? "";
      seen = { args, auth: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 };
      return { code: 0, output: "Disk|media|\n" };
    };
    const shares = await smbShares({ server: "nas.lan", user: "loge", password: "s3cret,x", domain: "HOME" }, exec);
    expect(shares).toEqual([{ name: "media", comment: "" }]);
    expect(seen?.args.join(" ")).not.toContain("s3cret");
    expect(seen?.auth).toBe("username=loge\npassword=s3cret,x\ndomain=HOME\n");
    expect(seen?.mode).toBe(0o600);
    const file = seen?.args.find((a) => a.startsWith("--authentication-file="))?.split("=")[1] ?? "";
    expect(existsSync(file)).toBe(false);
  });

  it("lists as guest without a user, and refuses servers that look like options", async () => {
    let args: string[] = [];
    await smbShares({ server: "10.0.0.5", user: "" }, async (_c, a) => {
      args = a;
      return { code: 0, output: "" };
    });
    expect(args).toContain("--no-pass");
    await expect(smbShares({ server: "-oProxy=x", user: "" })).rejects.toThrow(/host name/);
    expect(SERVER_RE.test("nas.lan")).toBe(true);
    expect(SERVER_RE.test("fd00::12")).toBe(true);
    expect(SERVER_RE.test("a b")).toBe(false);
  });

  it("fails with the reason when smbclient does", async () => {
    const exec: Exec = async () => ({ code: 1, output: "session setup failed: NT_STATUS_LOGON_FAILURE" });
    await expect(smbShares({ server: "nas", user: "u", password: "p" }, exec)).rejects.toThrow(/refused/);
  });
});

// ------------------------------------------------------------------ NFS exports

/** A fake portmapper + mountd: answers GETPORT with mountd's port and EXPORT with two exports, in two fragments. */
function fakeRpc(): Promise<{ pmap: number; close: () => void }> {
  const servers: Server[] = [];
  const listen = (answer: (xid: number) => number[] | Buffer[]) =>
    new Promise<number>((resolve) => {
      const s = createServer((sock) => {
        sock.once("data", (d: Buffer) => {
          const xid = d.readUInt32BE(4);
          const body = answer(xid);
          const frags = Buffer.isBuffer(body[0]) ? (body as Buffer[]) : [words(body as number[])];
          frags.forEach((f, i) => {
            const h = Buffer.alloc(4);
            h.writeUInt32BE(((i === frags.length - 1 ? 0x80000000 : 0) | f.length) >>> 0);
            sock.write(Buffer.concat([h, f]));
          });
        });
      });
      servers.push(s);
      s.listen(0, "127.0.0.1", () => resolve((s.address() as { port: number }).port));
    });
  const words = (w: number[]) => {
    const b = Buffer.alloc(w.length * 4);
    w.forEach((x, i) => {
      b.writeUInt32BE(x >>> 0, i * 4);
    });
    return b;
  };
  const str = (s: string) => {
    const b = Buffer.alloc(4 + ((s.length + 3) & ~3));
    b.writeUInt32BE(s.length);
    b.write(s, 4);
    return b;
  };
  const head = (xid: number) => [xid, 1, 0, 0, 0, 0];
  return (async () => {
    const mountd = await listen((xid) => {
      const all = Buffer.concat([
        words([...head(xid), 1]),
        str("/srv/media"),
        words([1]),
        str("192.168.1.0/24"),
        words([1]),
        str("tv.lan"),
        words([0, 1]),
        str("/export"),
        words([1]),
        str("*"),
        words([0, 0]),
      ]);
      return [all.subarray(0, 10), all.subarray(10)]; // two record fragments
    });
    const pmap = await listen((xid) => [...head(xid), mountd]);
    return { pmap, close: () => servers.forEach((s) => void s.close()) };
  })();
}

describe("NFS exports", () => {
  let close = () => {};
  afterAll(() => close());

  it("encodes an RPC call with record marking", () => {
    const b = rpcCall(7, 100000, 2, 3, [100005, 3, 6, 0]);
    expect(b.readUInt32BE(0)).toBe((0x80000000 | 56) >>> 0);
    expect([1, 2, 3, 4, 5, 6].map((i) => b.readUInt32BE(i * 4))).toEqual([7, 0, 2, 100000, 2, 3]);
  });

  it("asks the portmapper for mountd, then mountd for the exports", async () => {
    const f = await fakeRpc();
    close = f.close;
    expect(await nfsExports("127.0.0.1", f.pmap)).toEqual([
      { path: "/export", clients: ["*"] },
      { path: "/srv/media", clients: ["192.168.1.0/24", "tv.lan"] },
    ]);
  });

  it("says so when the server has no portmapper (NFSv4 only)", async () => {
    const s = createServer();
    const port = await new Promise<number>((r) =>
      s.listen(0, "127.0.0.1", () => r((s.address() as { port: number }).port)),
    );
    s.close();
    await expect(nfsExports("127.0.0.1", port)).rejects.toThrow(/type the export path/);
  });
});

// ------------------------------------------------------------------ mount probe

const smbCfg = (server = "nas", passwordFile?: string): Config =>
  parseConfig({
    version: 1,
    storage: { nas: { type: "smb", server, share: "media", user: "u", passwordFile }, media: "/", downloads: "/dl" },
    admin: { passwordFile: "/x" },
  });

function fakeDocker(fail: (opts: Record<string, string>) => string | undefined) {
  const volumes = new Map<string, Record<string, string>>();
  const log: string[] = [];
  const d = {
    hasImage: async () => true,
    listVolumes: async () => [...volumes.keys()].map((Name) => ({ Name, Labels: {} })),
    ensureVolume: async (name: string, _l: unknown, opts: Record<string, string>) => {
      volumes.set(name, opts);
      log.push(`create ${name}`);
      return "created";
    },
    removeVolume: async (name: string) => {
      volumes.delete(name);
      log.push(`remove ${name}`);
      return true;
    },
    runOnce: async (_img: string, cmd: string[], mounts: string[]) => {
      const opts = volumes.get(mounts[0]?.split(":")[0] ?? "") ?? {};
      const err = fail(opts);
      if (err) throw new Error(err);
      log.push(`list ${cmd[4]} ${mounts[0]}`);
      return { code: 0, output: "1000 1000 775\n1.2T\nDownloads\nFilme\n" };
    },
  };
  return { docker: d as unknown as Docker, volumes, log };
}

describe("finding the version that mounts", () => {
  it("tries newest first and stops at the first that mounts; probe volumes are removed", async () => {
    const f = fakeDocker((o) =>
      /vers=3/.test(o.o ?? "") ? "error while mounting volume: mount error(22): Invalid argument" : undefined,
    );
    const l = await listNas(f.docker, smbCfg(), "/", SMB_VERSIONS);
    expect(l).toMatchObject({ version: "2.1", exists: true, dirs: ["Downloads", "Filme"], free: "1.2T" });
    expect(l.failed.map((x) => x.version)).toEqual(["3.1.1", "3.0"]);
    expect(f.volumes.size).toBe(0);
    expect(f.log.filter((x) => x.startsWith("create")).every((x) => x.includes("loge-probe-"))).toBe(true);
  });

  it("stops at a refused login (not a version problem) and never shows the password", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-nas-"));
    const pw = join(dir, "nas.pass");
    (await import("node:fs")).writeFileSync(pw, "hunter2\n");
    const f = fakeDocker((o) => `failed to mount local volume: mount //nas/media, data: ${o.o}: permission denied`);
    const err = await listNas(f.docker, smbCfg("nas", pw), "/Filme", SMB_VERSIONS).catch((e: Error) => e.message);
    expect(err).toMatch(/SMB 3\.1\.1 did not mount\. The NAS refused the login/);
    expect(err).not.toContain("hunter2");
    expect(f.log.filter((x) => x.startsWith("create"))).toHaveLength(1);
  });

  it("goes on to NFSv3 when v4 does not find the path", async () => {
    // like the CI runner: v4 misses the path, v3 with locks needs rpc.statd on the host and is refused
    const f = fakeDocker((o) =>
      /nfsvers=4/.test(o.o ?? "")
        ? "mount :/srv/media: no such file or directory"
        : /nolock/.test(o.o ?? "")
          ? undefined
          : "connection refused",
    );
    const c = parseConfig({
      version: 1,
      storage: { nas: { type: "nfs", server: "nas", export: "/srv/media" }, media: "/", downloads: "/dl" },
      admin: { passwordFile: "/x" },
    });
    const l = await listNas(f.docker, c, "/", ["4.2", "4.1", "4", "3"]);
    expect(l.version).toBe("3");
    expect(l.failed).toHaveLength(3);
  });

  it("lists a sub-folder of the share", async () => {
    const f = fakeDocker(() => undefined);
    const l = await listNas(f.docker, smbCfg(), "Filme/", ["3.0"]);
    expect(l.path).toBe("/Filme");
    expect(f.log.find((x) => x.startsWith("list"))).toMatch(
      /^list \/nas\/Filme loge-probe-[0-9a-f]{8}-[0-9a-f]{6}:\/nas:ro$/,
    );
  });
});

describe("overlapping probes", () => {
  it("never remove each other's volume, and each lists a volume that mounts the share", async () => {
    const f = fakeDocker(() => undefined);
    const seen: { volume: string; opts?: Record<string, string> }[] = [];
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const runOnce = f.docker.runOnce.bind(f.docker);
    Object.assign(f.docker, {
      runOnce: async (img: string, cmd: string[], mounts: string[], ...rest: unknown[]) => {
        const volume = mounts[0]?.split(":")[0] ?? "";
        seen.push({ volume, opts: f.volumes.get(volume) });
        if (seen.length === 1) await held; // the first listing is still mounting when the second comes in
        return (runOnce as (...a: unknown[]) => Promise<unknown>)(img, cmd, mounts, ...rest);
      },
    });
    // a double click: same share, same version
    const a = listNas(f.docker, smbCfg(), "/", ["3.0"]);
    const b = listNas(f.docker, smbCfg(), "/Filme", ["3.0"]);
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toHaveLength(1);
    release();
    await Promise.all([a, b]);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.volume).not.toBe(seen[1]?.volume);
    for (const s of seen) expect(s.opts?.o).toMatch(/vers=3\.0/); // made by ensureVolume, not an empty local one
    const removed = f.log.filter((x) => x.startsWith("remove")).map((x) => x.slice(7));
    expect(removed).toEqual(seen.map((s) => s.volume)); // each by its own request, after its listing
    expect(f.volumes.size).toBe(0);
  });

  /** A mount that never answers: neither does the removal of its container and volume. */
  const hanging = () => {
    const f = fakeDocker(() => undefined);
    const tried: string[] = [];
    Object.assign(f.docker, {
      runOnce: (_img: string, _cmd: string[], mounts: string[]) => {
        tried.push(f.volumes.get(mounts[0]?.split(":")[0] ?? "")?.o?.match(/vers=([\d.]+)/)?.[1] ?? "?");
        return new Promise(() => {});
      },
    });
    return { ...f, tried };
  };

  it("give each version its time, the mount included, and an identical listing the same answer (#66)", async () => {
    const f = hanging();
    const t0 = Date.now();
    const first = listNas(f.docker, smbCfg(), "/", SMB_VERSIONS, 100);
    const again = listNas(f.docker, smbCfg(), "/", SMB_VERSIONS, 100);
    const errors = await Promise.all([first, again].map((p) => p.catch((e: Error) => e.message)));
    const ms = Date.now() - t0;
    const want = "SMB 3.1.1, 3.0, 2.1, 2.0 did not mount. The NAS did not answer within 0.1 s.";
    expect(errors).toEqual([want, want]);
    expect(f.tried).toEqual(SMB_VERSIONS); // once, not once per listing
    expect(ms).toBeGreaterThanOrEqual(390);
    expect(ms).toBeLessThan(790); // two rounds would take 800
    // it is not remembered: asked again later, Loge looks again
    await expect(listNas(f.docker, smbCfg(), "/", ["3.0"], 20)).rejects.toThrow("did not answer");
    expect(f.tried).toHaveLength(5);
  });

  it("keep listings with another password apart (#66)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-nas-"));
    const cfg = (pw: string) => {
      writeFileSync(join(dir, pw), pw);
      return smbCfg("nas", join(dir, pw));
    };
    const f = hanging();
    await Promise.allSettled(["one", "two"].map((pw) => listNas(f.docker, cfg(pw), "/", ["3.0"], 20)));
    expect(f.tried).toHaveLength(2);
  });

  it("do not hold up the folders an Apply makes, which have a limit of their own (#66)", async () => {
    const { createNasFolders } = await import("../src/storage.ts");
    const f = hanging();
    const c = smbCfg();
    const folders = { ...c, storage: { ...c.storage, media: "/Media", downloads: "/Media/dl" } } as Config;
    let listed = false;
    const listing = listNas(f.docker, c, "/", ["3.0"], 300)
      .catch(() => {})
      .finally(() => (listed = true));
    // the same share, answering again
    const g = fakeDocker(() => undefined);
    expect(await createNasFolders(g.docker, folders)).toEqual(["/Media", "/Media/dl"]);
    expect(g.volumes.size).toBe(0);
    await expect(createNasFolders(f.docker, folders, 20)).rejects.toThrow("The NAS did not answer within 0.02 s.");
    expect(listed).toBe(false);
    await listing;
  });

  it("do not wait for a leftover volume that cannot be removed (#66)", async () => {
    const f = fakeDocker(() => undefined);
    Object.assign(f.docker, { listVolumes: async () => Promise.reject(new Error("Docker is busy")) });
    expect((await listNas(f.docker, smbCfg(), "/", ["3.0"])).exists).toBe(true);
  });

  it("leave a young probe volume of another process alone and drop old leftovers", async () => {
    const { dropLeftoverProbes, PROBE_MAX_MS } = await import("../src/storage.ts");
    const now = Date.now();
    const removed: string[] = [];
    const docker = {
      listVolumes: async () => [
        { Name: "loge-probe-young", Labels: {}, CreatedAt: new Date(now - 5000).toISOString() },
        { Name: "loge-probe-old", Labels: {}, CreatedAt: new Date(now - PROBE_MAX_MS - 1000).toISOString() },
        { Name: "loge-probe-undated", Labels: {} },
      ],
      removeVolume: async (n: string) => {
        removed.push(n);
        return true;
      },
    } as unknown as Docker;
    expect(await dropLeftoverProbes(docker, now)).toBe(2);
    expect(removed).toEqual(["loge-probe-old", "loge-probe-undated"]);
  });

  it("drop old probe volumes when the panel starts, and only log when Docker fails", async () => {
    const { cleanupAtStart } = await import("../src/panel/server.ts");
    const { PROBE_MAX_MS } = await import("../src/storage.ts");
    const now = Date.now();
    const removed: string[] = [];
    const lines: string[] = [];
    const docker = {
      listContainers: async () => [],
      remove: async () => {},
      listVolumes: async (label?: string) =>
        label === "loge.probe=true"
          ? [
              { Name: "loge-probe-young", Labels: {}, CreatedAt: new Date(now - 5000).toISOString() },
              { Name: "loge-probe-old", Labels: {}, CreatedAt: new Date(now - PROBE_MAX_MS - 1000).toISOString() },
            ]
          : [],
      removeVolume: async (n: string) => {
        removed.push(n);
        return true;
      },
    };
    await cleanupAtStart(docker, (m) => lines.push(m), now);
    expect(removed).toEqual(["loge-probe-old"]);
    expect(lines).toEqual(["removed 1 leftover NAS probe volume"]);

    const broken = {
      ...docker,
      listVolumes: async () => {
        throw new Error("daemon says no");
      },
    };
    lines.length = 0;
    await expect(cleanupAtStart(broken, (m) => lines.push(m), now)).resolves.toBeUndefined();
    expect(lines).toEqual(["probe cleanup: daemon says no"]);
  });
});

// ------------------------------------------------------------------ the API: the saved password stays with its login

describe("storage dialog API", () => {
  it("uses the saved SMB password only for the server and user it was saved for", async () => {
    process.env.NODE_ENV = "production";
    const dir = mkdtempSync(join(tmpdir(), "loge-ux2-"));
    const f = fakeDocker(() => undefined);
    const made = await createApp(dir, f.docker);
    const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
    const cookies = (r: Response) =>
      r.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
    const post = (path: string, body: unknown, cookie = "") =>
      made.app.request(path, { method: "POST", headers: { ...H, Cookie: cookie }, body: JSON.stringify(body) });
    const setup = cookies(await post("/api/setup/token", { token: made.auth.token() }));
    const admin = await post("/api/setup/admin", { user: "admin", password: "correct horse" }, setup);
    const session = cookies(admin);
    // the API wants the cookie and the token the answer handed out
    Object.assign(H, { "X-Loge-Token": ((await admin.json()) as { apiToken: string }).apiToken });

    const storage = (server: string) => ({
      nas: { type: "smb", server, share: "media", user: "u", version: "3.0" },
      media: "/",
      downloads: "/downloads",
      uid: 1000,
      gid: 1000,
    });
    const put = await made.app.request("/api/config", {
      method: "PUT",
      headers: { ...H, Cookie: session },
      body: JSON.stringify({ storage: storage("nas.lan"), secrets: { nasPassword: "right" } }),
    });
    expect(put.status).toBe(200);

    const opts = async (server: string) => {
      const r = await post("/api/storage/nas/list", { storage: storage(server), path: "/" }, session);
      expect(r.status).toBe(200);
      const create = f.log.filter((x) => x.startsWith("create")).pop() ?? "";
      return create;
    };
    // the volume name carries a hash of the options: same login → the saved password is in them
    const same = await opts("nas.lan");
    const other = await opts("evil.lan");
    expect(same).not.toBe(other);
    const { nasVolume } = await import("../src/config.ts");
    const withPw = nasVolume(smbCfg("nas.lan", join(dir, "secrets", "nas.pass")), "/", "media").name;
    const without = nasVolume(smbCfg("evil.lan"), "/", "media").name;
    expect(same).toContain(withPw.replace("loge-nas-media-", "loge-probe-"));
    expect(other).toContain(without.replace("loge-nas-media-", "loge-probe-"));

    const bad = await post("/api/storage/smb/shares", { server: "-x", user: "" }, session);
    expect(bad.status).toBe(400);
  });
});

// ------------------------------------------------------------------ a folder on the share that does not exist yet

describe("storage test on a folder that is not on the share yet", () => {
  const cfg = (media: string, downloads: string) =>
    parseConfig({
      version: 1,
      storage: { nas: { type: "smb", server: "nas", share: "Media", user: "u" }, media, downloads },
      admin: { passwordFile: "/x" },
    });

  function shareDocker(existing: Set<string>) {
    const volumes = new Map<string, Record<string, string>>();
    const runs: { cmd: string[]; mounts: string[]; user?: string }[] = [];
    const d = {
      hasImage: async () => true,
      listVolumes: async () => [],
      ensureVolume: async (name: string, _l: unknown, opts: Record<string, string>) => {
        volumes.set(name, opts);
        return "created";
      },
      removeVolume: async (name: string) => volumes.delete(name),
      runOnce: async (_img: string, cmd: string[], mounts: string[], _n?: string, user?: string) => {
        for (const m of mounts) {
          const dev = volumes.get(m.split(":")[0] ?? "")?.device ?? "";
          const sub = dev.replace(/^\/\/nas\/Media/, "") || "/";
          if (!existing.has(sub))
            throw new Error(
              `error while mounting volume: failed to mount local volume: mount ${dev}: no such file or directory`,
            );
        }
        runs.push({ cmd, mounts, user });
        if (cmd[2]?.startsWith("for d;")) for (const p of cmd.slice(4)) existing.add(p);
        return { code: 0, output: "" };
      },
    };
    return { docker: d as unknown as Docker, volumes, runs };
  }

  it("creates the folder through the share's root as uid:gid, then mounts it", async () => {
    const { checkStorage } = await import("../src/storage.ts");
    const f = shareDocker(new Set(["/"]));
    const r = await checkStorage(f.docker, cfg("/test", "/test/downloads"));
    expect(r.ok).toBe(true);
    expect(r.lines.map((l) => l.text)).toContain("created /test, /test/downloads on the share");
    const mk = f.runs.find((x) => x.cmd[2]?.startsWith("for d;"));
    expect(mk?.mounts[0]).toMatch(/^loge-probe-[0-9a-f]{8}-[0-9a-f]{6}:\/nas$/);
    expect(mk?.user).toBe("1000:1000");
    expect([...f.volumes.keys()].some((v) => v.startsWith("loge-probe-"))).toBe(false);
  });

  it("does not touch the share when the folder is there", async () => {
    const { checkStorage } = await import("../src/storage.ts");
    const f = shareDocker(new Set(["/", "/test"]));
    const r = await checkStorage(f.docker, cfg("/test", "/test/downloads"));
    expect(r.ok).toBe(true);
    expect(f.runs.some((x) => x.cmd[2]?.startsWith("for d;"))).toBe(false);
  });

  it("still says the share does not exist when even its root does not mount", async () => {
    const { checkStorage } = await import("../src/storage.ts");
    const f = shareDocker(new Set());
    const r = await checkStorage(f.docker, cfg("/test", "/test/downloads"));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^The share or export does not exist\./);
  });
});

describe("the hardlink part of the storage test (#34)", () => {
  const local = (over: object) =>
    parseConfig({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
      plugins: ["core", "downloads"],
      mode: "download",
      ...over,
    });
  /** Runs the test with a helper whose `ln` answers `link`; returns the result and the scripts. */
  async function test(c: ReturnType<typeof local>, link = { code: 0, output: "" }) {
    const { checkStorage } = await import("../src/storage.ts");
    const scripts: string[] = [];
    const docker = {
      hasImage: async () => true,
      runOnce: async (_img: string, cmd: string[]) => {
        scripts.push(cmd[2] ?? "");
        return cmd[2]?.includes("ln ") ? link : { code: 0, output: "" };
      },
    };
    const r = await checkStorage(docker as unknown as Docker, c);
    const about = r.lines.filter((l) => /hardlink|separate mounts/.test(l.text));
    return { r, about, ln: scripts.filter((s) => s.includes("ln ")), all: scripts.join("\n") };
  }

  it("links into a folder of the content there is", async () => {
    for (const content of [["series"], ["anime"]]) {
      const tv = await test(local({ content }));
      expect(tv.ln).toHaveLength(1);
      expect(tv.ln[0]).toContain("b='/media/TV/.loge-hl'");
      expect(tv.all).not.toContain("Movies");
      expect(tv.r).toMatchObject({ ok: true, hardlinks: true });
    }
    expect((await test(local({ content: ["movies", "series"] }))).ln[0]).toContain("b='/media/Movies/.loge-hl'");
  });

  it("says nothing about imports where there are none", async () => {
    const apart = { storage: { media: "/srv/media", downloads: "/srv/downloads" } };
    for (const c of [
      local({ plugins: ["core", "streaming"], mode: "streaming" }),
      local({ plugins: ["core", "streaming", "audiobooks"], mode: "streaming" }),
      local({ plugins: ["core", "streaming"], mode: "streaming", ...apart }),
    ]) {
      const t = await test(c);
      expect(t.r.ok).toBe(true);
      expect(t.r).not.toHaveProperty("hardlinks");
      expect(t.about).toEqual([]);
      expect(t.ln).toEqual([]);
    }
    const copies = await test(local(apart));
    expect(copies.r.hardlinks).toBe(false);
    expect(copies.about).toMatchObject([{ ok: false, text: expect.stringContaining("separate mounts") }]);
  });

  it("gives the reason when a link fails, and still passes", async () => {
    for (const [output, text] of [
      ["ln: /media/Movies/.loge-hl: Cross-device link\n", "no hardlinks here (Cross-device link): imports"],
      ["ln: /media/Movies/.loge-hl: Operation not permitted", "no hardlinks here (Operation not permitted): imports"],
      ["", "no hardlinks here: imports"],
    ] as const) {
      const t = await test(local({}), { code: 1, output });
      expect(t.r).toMatchObject({ ok: true, hardlinks: false });
      expect(t.about).toEqual([{ ok: false, text: `${text} will copy files` }]);
    }
  });
});
