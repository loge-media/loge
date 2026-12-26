// A folder on this host that already has files keeps its owner: the storage check hands only folders it made (or that
// are empty) to the services' uid:gid, says which ones it left alone, and names folders by their path on the host.
// The helper's scripts run in a real shell on a temporary folder; `stat` and `chown` are stand-ins that report a
// foreign owner for Movies and record what would have been handed over.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import type { Docker } from "../src/docker.ts";
import { checkStorage, foreignOwnerWarning, suggestedOwner } from "../src/storage.ts";

const posix = process.platform !== "win32";
const root = process.getuid?.() === 0;

function host() {
  const dir = mkdtempSync(join(tmpdir(), "loge-storage-owner-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "chown.log");
  writeFileSync(log, "");
  // Who owns what: Movies belongs to the NAS's first user, a folder the helper (root) makes to root until it is
  // handed over. `chown` records the new owner, `stat` reads it back.
  const owners = join(dir, "owners");
  mkdirSync(owners);
  const key = `"$(printf %s "$p" | tr -c 'A-Za-z0-9' _)"`;
  writeFileSync(
    join(bin, "stat"),
    `#!/bin/sh\n[ -n "$STAT_FAILS" ] && exit 1\nfor a; do p=$a; done\nif [ -f '${owners}'/${key} ]; then o=$(cat '${owners}'/${key}); else case "$p" in *Movies*) o=1026:100;; *) o=0:0;; esac; fi\ncase "$2" in *owner*) echo "owner $o, mode 755";; *) echo "$o";; esac\n`,
  );
  writeFileSync(
    join(bin, "chown"),
    `#!/bin/sh\necho "$@" >> '${log}'\no=$1; shift\nfor p; do echo "$o" > '${owners}'/${key}; done\n`,
  );
  // an `ls` that cannot read a folder named in LS_FAILS
  writeFileSync(
    join(bin, "ls"),
    `#!/bin/sh\nfor a; do p=$a; done\ncase "$p" in *"\${LS_FAILS:-//none//}"*) echo "ls: $p: Input/output error" >&2; exit 2;; esac\nexec /bin/ls "$@"\n`,
  );
  chmodSync(join(bin, "ls"), 0o755);
  chmodSync(join(bin, "stat"), 0o755);
  chmodSync(join(bin, "chown"), 0o755);
  const media = join(dir, "media");
  mkdirSync(join(media, "Movies"), { recursive: true });
  writeFileSync(join(media, "Movies", "Fixture Film (1999).mkv"), "x");
  const users: (string | undefined)[] = [];
  /** extra environment for the stand-ins (LS_FAILS, STAT_FAILS, STAT_FAILS_AS_USER) */
  const env: Record<string, string> = {};
  const docker = {
    hasImage: async () => true,
    runOnce: async (_img: string, cmd: string[], _mounts: string[], _net?: string, user?: string) => {
      users.push(user);
      // the container's /media is this test's folder
      const script = (cmd[2] ?? "").replaceAll("'/media", `'${media}`);
      // STAT_FAILS_AS_USER: the services' user may not even look at the folder (DSM's permissions), root may
      const asUser = user && env.STAT_FAILS_AS_USER ? { STAT_FAILS: "1" } : {};
      const r = spawnSync("sh", ["-c", script], {
        env: { ...process.env, ...env, ...asUser, PATH: `${bin}:${process.env.PATH}` },
        encoding: "utf8",
      });
      return { code: r.status ?? 1, output: `${r.stdout}${r.stderr}`.replaceAll(media, "/media") };
    },
  } as unknown as Docker;
  /** say who a folder belongs to, as `chown` on the host would have */
  const owns = (path: string, owner: string) => writeFileSync(join(owners, path.replace(/[^A-Za-z0-9]/g, "_")), owner);
  return {
    docker,
    media,
    users,
    env,
    owns,
    chowned: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
  };
}

const cfg = (storage: Record<string, unknown> = {}) =>
  parseConfig({
    version: 1,
    storage: { media: "/srv/library", downloads: "/srv/library/downloads", ...storage },
    plugins: ["core", "downloads"],
  });

describe.skipIf(!posix)("a media folder on this host that already has files", () => {
  it("keeps its owner, while the folders Loge makes go to the services' user", async () => {
    const h = host();
    const r = await checkStorage(h.docker, cfg());
    expect(r.ok).toBe(true);
    const chowned = h.chowned().join("\n");
    expect(chowned).not.toMatch(/Movies/);
    expect(chowned).toMatch(/1000:1000 .*\/media\/TV/);
    expect(chowned).toMatch(/1000:1000 .*\/media\/downloads/);
    expect(r.foreign).toEqual([{ path: "/srv/library/Movies", owner: "1026:100" }]);
    expect(foreignOwnerWarning(cfg(), r)).toMatch(/\/srv\/library\/Movies already has files and belongs to 1026:100/);
    expect(foreignOwnerWarning(cfg(), r)).toMatch(/1026:100.*\/srv\/library\/loge/s);
  });

  it("names the folders by their path on this host, not inside the containers", async () => {
    const h = host();
    const r = await checkStorage(h.docker, cfg());
    const text = r.lines.map((l) => l.text).join("\n");
    expect(text).toContain("/srv/library/Movies");
    expect(text).toContain("/srv/library/downloads");
    expect(text).not.toMatch(/(^|[\s,])\/media\//m);
  });

  it("hands an empty folder that was there to the services' user", async () => {
    const h = host();
    mkdirSync(join(h.media, "TV"));
    const r = await checkStorage(h.docker, cfg());
    expect(r.ok).toBe(true);
    expect(h.chowned().join("\n")).toMatch(/1000:1000 .*\/media\/TV/);
    expect(r.foreign).toHaveLength(1);
  });

  it.skipIf(root)("says how to go on when the services' user cannot write there", async () => {
    const h = host();
    chmodSync(join(h.media, "Movies"), 0o555);
    const r = await checkStorage(h.docker, cfg());
    chmodSync(join(h.media, "Movies"), 0o755);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/cannot write in \/srv\/library\/Movies/);
    expect(r.error).toMatch(/already has files and belongs to 1026:100/);
    expect(r.error).toMatch(/does not change the owner/);
    expect(r.error).toMatch(/run Loge as 1026:100/i);
    expect(r.error).toMatch(/\/srv\/library\/loge/);
    expect(h.chowned().join("\n")).not.toMatch(/Movies/);
  });

  it("has nothing to say about folders that belong to the services' user", async () => {
    const h = host();
    writeFileSync(join(h.media, "notes.txt"), "x");
    mkdirSync(join(h.media, "TV"));
    writeFileSync(join(h.media, "TV", "Fixture Show S01E01.mkv"), "x");
    h.owns(join(h.media, "TV"), "1000:1000");
    const r = await checkStorage(h.docker, cfg());
    expect(r.foreign?.map((f) => f.path)).toEqual(["/srv/library/Movies"]);
    expect(h.chowned().join("\n")).not.toMatch(/\/media\/TV/);
  });

  it.skipIf(root)("creates nothing before it knows it can write, so taking the suggested owner works", async () => {
    const h = host();
    chmodSync(join(h.media, "Movies"), 0o555);
    const first = await checkStorage(h.docker, cfg());
    expect(first.ok).toBe(false);
    expect(first.foreign).toEqual([{ path: "/srv/library/Movies", owner: "1026:100" }]);
    // nothing was made or handed over on the way to that answer
    expect(existsSync(join(h.media, "downloads"))).toBe(false);
    expect(existsSync(join(h.media, "TV"))).toBe(false);
    expect(h.chowned()).toEqual([]);

    // the suggested owner (who may write there)
    chmodSync(join(h.media, "Movies"), 0o755);
    const as1026 = cfg({ uid: 1026, gid: 100 });
    const second = await checkStorage(h.docker, as1026);
    expect(second.ok).toBe(true);
    expect(second.foreign).toBeUndefined();
    // and the same again, as every Apply does: still fine, nothing left over that belongs to the first try
    const third = await checkStorage(h.docker, as1026);
    expect(third.ok).toBe(true);
    expect(third.foreign).toBeUndefined();
    expect(third.lines.every((l) => l.ok)).toBe(true);
  });

  it("keeps the owner of a media folder that is also the downloads folder", async () => {
    const h = host();
    writeFileSync(join(h.media, "notes.txt"), "x");
    const r = await checkStorage(h.docker, cfg({ downloads: "/srv/library" }));
    expect(r.ok).toBe(true);
    // the folder itself had files and belonged to root: left alone, though Loge made folders in it
    expect(r.foreign?.map((f) => `${f.path} ${f.owner}`)).toEqual(["/srv/library/Movies 1026:100", "/srv/library 0:0"]);
    expect(h.chowned().some((l) => /\/media$/.test(l))).toBe(false);
  });

  it("leaves a folder alone when it cannot look into it or read its owner", async () => {
    const h = host();
    mkdirSync(join(h.media, "TV"));
    h.env.LS_FAILS = "/TV";
    const r = await checkStorage(h.docker, cfg());
    expect(h.chowned().join("\n")).not.toMatch(/\/media\/TV/);
    expect(r.foreign?.map((f) => f.path)).toContain("/srv/library/TV");

    const g = host();
    g.env.STAT_FAILS = "1";
    const s = await checkStorage(g.docker, cfg());
    expect(g.chowned().join("\n")).not.toMatch(/Movies/);
    expect(s.foreign?.[0]).toEqual({ path: "/srv/library/Movies", owner: "?:?" });
    expect(foreignOwnerWarning(cfg(), s)).not.toMatch(/run Loge as/);
  });

  it("counts a folder with files of somebody's as having files, whatever they are called", async () => {
    const h = host();
    mkdirSync(join(h.media, "TV"));
    writeFileSync(join(h.media, "TV", ".loge-archive"), "x");
    writeFileSync(join(h.media, "TV", ".loge-write-test"), "x");
    await checkStorage(h.docker, cfg());
    // root's (0:0) folder with a file that is not Loge's own test file: not handed over
    expect(h.chowned().join("\n")).not.toMatch(/\/media\/TV/);
  });

  it("never suggests running as root, or as one of several owners", () => {
    const one = foreignOwnerWarning(cfg(), { foreign: [{ path: "/srv/library/Movies", owner: "0:0" }] });
    expect(one).toMatch(/belongs to 0:0/);
    expect(one).not.toMatch(/run Loge as/);
    expect(suggestedOwner({ foreign: [{ path: "/a", owner: "0:0" }] })).toBeNull();
    expect(suggestedOwner({ foreign: [{ path: "/a", owner: "?:?" }] })).toBeNull();
    expect(
      suggestedOwner({
        foreign: [
          { path: "/a", owner: "1026:100" },
          { path: "/b", owner: "1027:100" },
        ],
      }),
    ).toBeNull();
    expect(suggestedOwner({ foreign: [{ path: "/a", owner: "1026:100" }] })).toBe("1026:100");
  });

  it.skipIf(root)("on a Synology, names the owner as root sees it and the shared folder's permissions", async () => {
    const h = host();
    h.env.STAT_FAILS_AS_USER = "1";
    chmodSync(join(h.media, "Movies"), 0o555);
    h.docker.info = async () => ({ ServerVersion: "24.0.2", OperatingSystem: "Synology NAS" });
    const r = await checkStorage(h.docker, cfg({ media: "/volume1/Media", downloads: "/volume1/Media/downloads" }));
    chmodSync(join(h.media, "Movies"), 0o755);
    expect(r.ok).toBe(false);
    // the services' user could not read the owner: it is no longer an empty "()"
    expect(r.error).toMatch(
      /cannot write in \/volume1\/Media\/Movies \(owner 1026:100, mode 755; uid 1000:1000 may not even open it\)/,
    );
    expect(r.error).toMatch(/run Loge as 1026:100/);
    expect(r.error).toMatch(/Control Panel → Shared Folder → Edit → Permissions/);
    expect(r.error).not.toMatch(/sudo chown/);
    expect(r.error).not.toMatch(/Everyone/i);
    expect(r.error).not.toMatch(/LOGE-UNREADABLE/);
  });

  it.skipIf(root)("still suggests chown on another Linux host, also with a folder named /volume1", async () => {
    const h = host();
    h.docker.info = async () => ({ ServerVersion: "29.0.0", OperatingSystem: "Debian GNU/Linux 13 (trixie)" });
    h.env.STAT_FAILS_AS_USER = "1";
    chmodSync(join(h.media, "Movies"), 0o555);
    const r = await checkStorage(h.docker, cfg({ media: "/volume1/Media", downloads: "/volume1/Media/downloads" }));
    // Docker does not say what it runs on: the same
    h.docker.info = () => Promise.reject(new Error("connect EACCES /var/run/docker.sock"));
    expect((await checkStorage(h.docker, cfg())).error).toMatch(/sudo chown -R 1000:1000/);
    chmodSync(join(h.media, "Movies"), 0o755);
    expect(r.error).toMatch(/\(owner 1026:100, mode 755; uid 1000:1000 may not even open it\)/);
    expect(r.error).toMatch(/sudo chown -R 1000:1000/);
    expect(r.error).not.toMatch(/Synology/);
  });

  it.skipIf(root)("names only paths on this host when it cannot write", async () => {
    const h = host();
    chmodSync(join(h.media, "Movies"), 0o555);
    const r = await checkStorage(h.docker, cfg());
    chmodSync(join(h.media, "Movies"), 0o755);
    expect(r.error).not.toMatch(/(^|[\s,:'"])\/media\//m);
    expect(r.error).not.toMatch(/loge-storage-owner/);
  });
});
