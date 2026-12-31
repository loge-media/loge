import { spawnSync } from "node:child_process";
import { createCipheriv, scryptSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  BackupError,
  type Bundle,
  backupJob,
  exportBundle,
  exportCommand,
  goesWithContainer,
  importBundle,
  importCommand,
  pathProblem,
  readAll,
  readBundle,
} from "../src/backup.ts";
import { readPassphrase } from "../src/backup-crypt.ts";
import { versions } from "../src/catalog.ts";
import { parseConfig } from "../src/config.ts";
import type { Ctx } from "../src/ctx.ts";
import { runJob } from "../src/jobs.ts";
import { acquireRunLock, LockedError } from "../src/lock.ts";
import { jobs } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";
import { backupData, restoreData } from "../src/update-copy.ts";

// not "loge-backup-": panel-backup.test.ts, which runs at the same time, watches the folders with that name
const tmp = () => mkdtempSync(join(tmpdir(), "loge-bundle-"));
const mode = (p: string) => statSync(p).mode & 0o777;
const b64 = (s: string) => Buffer.from(s).toString("base64");
const YAML = "version: 1\nadmin: { user: admin, passwordFile: /data/secrets/admin.pass }\n";
/** The panel's own keys, and marks of what earlier runs did inside the services. */
const STATE = {
  "panel.setupDone": true,
  "panel.lastRun": { kind: "apply", failed: 0 },
  "panel.lastApply": { kind: "apply", failed: 0, rev: 3 },
  "panel.follows": { rev: 3, profilesRev: 3 },
  "panel.currentRun": { kind: "test", rev: 3 },
  "sonarr.login": "hash of the password set there",
  "stream.user": { uuid: "abc", hash: "config hash" },
  jobs: { favourites: { at: "2026-11-01T00:00:00.000Z", status: "ok" } },
};
/** What an import leaves of it: nothing is applied on the new host yet. */
const PORTABLE = `${JSON.stringify({ "panel.setupDone": true, "panel.follows": { at: "", rev: -1, profilesRev: -1 } }, null, 2)}\n`;
const USER = { id: "u1", name: "admin", email: "admin@loge.invalid" };

/** A data dir as a set-up install leaves it, plus everything else that lives in /data and must stay out of a bundle. */
function install(yaml = YAML): { dir: string; db: DatabaseSync } {
  const dir = tmp();
  writeFileSync(join(dir, "loge.yaml"), yaml, { mode: 0o600 });
  writeFileSync(join(dir, "state.json"), `${JSON.stringify(STATE, null, 2)}\n`, { mode: 0o600 });
  mkdirSync(join(dir, "secrets"), { mode: 0o700 });
  writeFileSync(join(dir, "secrets", "admin.pass"), "correct horse\n", { mode: 0o600 });
  writeFileSync(join(dir, "secrets", "sonarr.apikey"), "0123456789abcdef\n", { mode: 0o600 });
  writeFileSync(join(dir, "secrets", "panel.secret"), Buffer.from([0, 255, 10, 13, 128]), { mode: 0o600 });
  const db = new DatabaseSync(join(dir, "panel.db"));
  db.exec("CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT, email TEXT)");
  db.prepare("INSERT INTO user VALUES (?, ?, ?)").run(USER.id, USER.name, USER.email);

  writeFileSync(join(dir, "loge.yaml.tmp"), "half");
  writeFileSync(join(dir, "state.json.tmp"), "half");
  writeFileSync(join(dir, "secrets", "nas.pass.tmp"), "half");
  writeFileSync(join(dir, "secrets", "nas.pass.trial"), "typed for a test");
  mkdirSync(join(dir, "secrets", "folder"));
  mkdirSync(join(dir, "update", "20261101", "data", "secrets"), { recursive: true });
  writeFileSync(join(dir, "update", "plan.json"), "{}");
  writeFileSync(join(dir, "update", "20261101", "data", "secrets", "admin.pass"), "old\n");
  mkdirSync(join(dir, "backup"));
  writeFileSync(join(dir, "backup", "loge-0.1.0-20260101-0000.json.gz"), "older bundle");
  writeFileSync(join(dir, "run.lock.takeover"), "");
  return { dir, db };
}

const bundleOf = (path: string) => JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")) as Bundle;

/** A hand-made bundle file. */
function craft(over: Record<string, unknown> = {}, files: Record<string, string> = { "loge.yaml": b64(YAML) }): string {
  const path = join(tmp(), "bundle.json.gz");
  const bundle = { format: 1, loge: versions.loge, created: new Date().toISOString(), files, ...over };
  writeFileSync(path, gzipSync(JSON.stringify(bundle)));
  return path;
}

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(BackupError);
    return (e as Error).message;
  }
  throw new Error("was not refused");
};

/** Every file below `dir` (not `skip`) with its content, to compare a folder before and after. */
function tree(dir: string, skip: string[] = [], base = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(join(dir, base), { withFileTypes: true })) {
    const rel = join(base, e.name);
    if (skip.includes(rel)) continue;
    if (e.isDirectory()) Object.assign(out, tree(dir, skip, rel));
    else out[rel] = readFileSync(join(dir, rel)).toString("base64");
  }
  return out;
}

describe("loge export", () => {
  it("writes one 0600 file with loge.yaml, the secrets, state.json and panel.db, and nothing else from /data", () => {
    const { dir, db } = install();
    const r = exportBundle(dir, undefined, new Date(2026, 10, 14, 9, 5));
    db.close();
    expect(r.path).toBe(join(dir, "backup", `loge-${versions.loge}-20261114-0905.json.gz`));
    expect(mode(r.path)).toBe(0o600);
    expect(existsSync(`${r.path}.tmp`)).toBe(false);
    const b = bundleOf(r.path);
    expect(b.format).toBe(1);
    expect(b.loge).toBe(versions.loge);
    expect(new Date(b.created).getTime()).toBe(new Date(2026, 10, 14, 9, 5).getTime());
    expect(Object.keys(b.files).sort()).toEqual([
      "loge.yaml",
      "panel.db",
      "secrets/admin.pass",
      "secrets/panel.secret",
      "secrets/sonarr.apikey",
      "state.json",
    ]);
    expect(r.files.sort()).toEqual(Object.keys(b.files).sort());
    expect(r.skipped).toEqual(["secrets/folder"]);
    expect(existsSync(join(dir, "run.lock"))).toBe(false);
  });

  it("takes --out as a file or as a folder, with mode 0600 either way", () => {
    const { dir, db } = install();
    db.close();
    const out = tmp();
    const file = exportBundle(dir, join(out, "sub", "mine.json.gz"));
    expect(file.path).toBe(join(out, "sub", "mine.json.gz"));
    expect(mode(file.path)).toBe(0o600);
    // an existing, wider file is replaced, not written through
    writeFileSync(join(out, "wide.json.gz"), "x", { mode: 0o644 });
    expect(mode(exportBundle(dir, join(out, "wide.json.gz")).path)).toBe(0o600);
    const inFolder = exportBundle(dir, out, new Date(2026, 0, 2, 3, 4));
    expect(inFolder.path).toBe(join(out, `loge-${versions.loge}-20260102-0304.json.gz`));
    expect(mode(inFolder.path)).toBe(0o600);
  });

  it("copies panel.db consistently while the panel has it open in WAL mode", () => {
    const { dir, db } = install();
    db.exec("PRAGMA journal_mode = WAL");
    db.prepare("INSERT INTO user VALUES ('u2', 'second', 's@loge.invalid')").run();
    expect(existsSync(join(dir, "panel.db-wal"))).toBe(true); // the new row is only in the WAL so far
    const b = bundleOf(exportBundle(dir).path);
    expect(Object.keys(b.files).filter((f) => f.startsWith("panel.db"))).toEqual(["panel.db"]);
    const copy = join(tmp(), "copy.db");
    writeFileSync(copy, Buffer.from(b.files["panel.db"] ?? "", "base64"));
    const c = new DatabaseSync(copy);
    expect(c.prepare("SELECT id FROM user ORDER BY id").all()).toEqual([{ id: "u1" }, { id: "u2" }]);
    c.close();
    db.close();
  });

  it("refuses a folder without loge.yaml and creates nothing there", () => {
    const dir = tmp();
    expect(refusal(() => exportBundle(dir))).toMatch(/nothing to export/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("is refused while a run holds the lock", () => {
    const { dir, db } = install();
    db.close();
    const run = acquireRunLock(dir, "panel apply");
    expect(() => exportBundle(dir)).toThrow(LockedError);
    expect(readdirSync(join(dir, "backup"))).toEqual(["loge-0.1.0-20260101-0000.json.gz"]);
    run.release();
    exportBundle(dir);
  });

  it("names the files loge.yaml points to outside secrets/", () => {
    const elsewhere = join(tmp(), "admin.pass");
    writeFileSync(elsewhere, "mine\n");
    const { dir, db } = install(`version: 1\nadmin: { user: admin, passwordFile: ${elsewhere} }\n`);
    db.close();
    expect(exportBundle(dir).outside).toEqual([elsewhere]);
    // a file in this install's secrets/ is in the bundle
    const own = install();
    own.db.close();
    writeFileSync(join(own.dir, "loge.yaml"), `version: 1\nadmin: { passwordFile: ${own.dir}/secrets/admin.pass }\n`);
    expect(exportBundle(own.dir).outside).toEqual([]);
  });
});

describe("loge import", () => {
  it("restores an export into an empty folder: files byte for byte, the panel's part of state.json, the same user", () => {
    const { dir, db } = install();
    const { path } = exportBundle(dir);
    db.close();
    const to = join(tmp(), "data"); // does not exist yet
    const r = importBundle(to, path);
    expect(r.replaced).toBe(false);
    expect(r.bundle.loge).toBe(versions.loge);
    expect(readdirSync(to).sort()).toEqual(["loge.yaml", "panel.db", "secrets", "state.json"]);
    for (const f of ["loge.yaml", "secrets/admin.pass", "secrets/sonarr.apikey", "secrets/panel.secret"]) {
      expect(readFileSync(join(to, f)).equals(readFileSync(join(dir, f))), f).toBe(true);
      expect(mode(join(to, f)), f).toBe(0o600);
    }
    // what earlier runs did inside the services is not true on a host with new service volumes
    expect(readFileSync(join(to, "state.json"), "utf8")).toBe(PORTABLE);
    expect(mode(join(to, "state.json"))).toBe(0o600);
    expect(readdirSync(join(to, "secrets")).sort()).toEqual(["admin.pass", "panel.secret", "sonarr.apikey"]);
    expect(mode(join(to, "secrets"))).toBe(0o700);
    expect(mode(join(to, "panel.db"))).toBe(0o600);
    const restored = new DatabaseSync(join(to, "panel.db"));
    expect(restored.prepare("SELECT id, name, email FROM user").all()).toEqual([USER]);
    restored.close();
  });

  it("takes the profiles' accounts along, to be looked for, also from a backup without the settings of today", () => {
    const { dir, db } = install();
    db.close();
    const mia = { userId: "a1", lock: "pin" };
    const state = (profiles: unknown) =>
      writeFileSync(join(dir, "state.json"), JSON.stringify({ "jellyfin.profiles": profiles }));
    state({ mia, half: { userId: "", lock: "unset", half: true }, odd: 3 });
    const { path } = exportBundle(dir);
    const accounts = (to: string) => JSON.parse(readFileSync(join(to, "state.json"), "utf8"))["jellyfin.profiles"];
    const to = join(tmp(), "data");
    importBundle(to, path);
    expect(accounts(to)).toEqual({ mia: { ...mia, restored: true } });
    // what today's settings know is newer, and a damaged state.json is no reason not to import
    state({ mia: { userId: "a2", lock: "open", off: true }, tom: { userId: "b1", lock: "open" } });
    importBundle(dir, path, { force: true });
    expect(accounts(dir)).toEqual({
      mia: { userId: "a2", lock: "open", off: true, restored: true },
      tom: { userId: "b1", lock: "open", restored: true },
    });
    writeFileSync(join(dir, "state.json"), '{"jellyfin.pro');
    importBundle(dir, path, { force: true });
    expect(accounts(dir)).toEqual({ mia: { ...mia, restored: true } });
  });

  it("refuses an existing config without --force and leaves it alone", () => {
    const { dir, db } = install();
    const { path } = exportBundle(dir);
    db.close();
    const other = install("version: 1\n# the other install\n");
    other.db.close();
    const before = tree(other.dir);
    expect(refusal(() => importBundle(other.dir, path))).toMatch(/set up already.*--force/);
    expect(tree(other.dir)).toEqual(before);
  });

  it("with --force replaces settings, secrets and panel.db as a whole and keeps the rest of /data", () => {
    const { dir, db } = install();
    const { path } = exportBundle(dir);
    db.close();
    const other = install("version: 1\n# the other install\n");
    other.db.exec("PRAGMA journal_mode = WAL");
    other.db.exec("DELETE FROM user");
    writeFileSync(join(other.dir, "secrets", "radarr.apikey"), "only here\n");
    mkdirSync(join(other.dir, ".import-killed", "new"), { recursive: true }); // an import that was killed
    const rest = tree(other.dir, ["loge.yaml", "state.json", "secrets", "panel.db", "panel.db-wal", "panel.db-shm"]);

    const r = importBundle(other.dir, path, { force: true });
    other.db.close();
    expect(r.replaced).toBe(true);
    expect(readFileSync(join(other.dir, "loge.yaml"), "utf8")).toBe(YAML);
    // no secret of the old install survives, nor its WAL next to the new database
    expect(readdirSync(join(other.dir, "secrets")).sort()).toEqual(["admin.pass", "panel.secret", "sonarr.apikey"]);
    expect(readdirSync(other.dir).filter((n) => n.startsWith("panel.db"))).toEqual(["panel.db"]);
    expect(readdirSync(other.dir).filter((n) => n.startsWith(".import-"))).toEqual([]);
    const restored = new DatabaseSync(join(other.dir, "panel.db"));
    expect(restored.prepare("SELECT id, name, email FROM user").all()).toEqual([USER]);
    restored.close();
    // update copies, older bundles and the like are untouched
    const saved = r.previous?.path.slice(other.dir.length + 1) ?? "none";
    expect(tree(other.dir, ["loge.yaml", "state.json", "secrets", "panel.db", saved])).toEqual(rest);
    expect(existsSync(join(other.dir, "run.lock"))).toBe(false);
  });

  it("replaces what a panel that never finished setup left behind, without --force", () => {
    const { dir, db } = install();
    const { path } = exportBundle(dir);
    db.close();
    const fresh = tmp();
    mkdirSync(join(fresh, "secrets"));
    writeFileSync(join(fresh, "secrets", "panel.secret"), "of the new host\n");
    writeFileSync(join(fresh, "secrets", "jellyfin.apikey"), "stray\n");
    writeFileSync(join(fresh, "state.json"), '{"panel.draft":{}}');
    writeFileSync(join(fresh, "panel.db-journal"), "left by a crash");
    importBundle(fresh, path);
    expect(readdirSync(fresh).filter((n) => n.startsWith("panel.db"))).toEqual(["panel.db"]);
    expect(readdirSync(join(fresh, "secrets")).sort()).toEqual(["admin.pass", "panel.secret", "sonarr.apikey"]);
    expect(readFileSync(join(fresh, "secrets", "panel.secret")).equals(Buffer.from([0, 255, 10, 13, 128]))).toBe(true);
    expect(readFileSync(join(fresh, "state.json"), "utf8")).toBe(PORTABLE);
  });

  it("puts every old file back when the swap fails half-way", () => {
    const { dir, db } = install();
    const { path } = exportBundle(dir);
    db.close();
    const other = install("version: 1\n# the other install\n");
    other.db.close();
    writeFileSync(join(other.dir, "secrets", "radarr.apikey"), "only here\n");
    const before = tree(other.dir);
    // 4 old entries move out, then the new ones move in: fail on each rename once
    for (let failAt = 1; failAt <= 8; failAt++) {
      let n = 0;
      const rename = ((from: string, to: string) => {
        if (++n === failAt) throw new Error("disk says no");
        renameSync(from, to);
      }) as typeof renameSync;
      expect(() => importBundle(other.dir, path, { force: true, rename }), `rename ${failAt}`).toThrow("disk says no");
      expect(tree(other.dir), `rename ${failAt}`).toEqual(before);
      expect(existsSync(join(other.dir, "run.lock"))).toBe(false);
    }
    importBundle(other.dir, path, { force: true });
    expect(readFileSync(join(other.dir, "loge.yaml"), "utf8")).toBe(YAML);
  });

  it("is refused while a run holds the lock, also with --force", () => {
    const { dir, db } = install();
    const { path } = exportBundle(dir);
    db.close();
    const other = install("version: 1\n# the other install\n");
    other.db.close();
    const run = acquireRunLock(other.dir, "cli apply");
    const before = tree(other.dir);
    expect(() => importBundle(other.dir, path, { force: true })).toThrow(LockedError);
    expect(tree(other.dir)).toEqual(before);
    run.release();
  });

  it("refuses paths that leave the data folder or are not one of the four kinds", () => {
    for (const p of [
      "../x",
      "secrets/../../x",
      "/etc/passwd",
      "C:\\x",
      "..\\x",
      "update/plan.json",
      "run.lock",
      "run.lock.takeover",
      "backup/old.json.gz",
      "panel.db-wal",
      "secrets",
      "secrets/",
      "secrets/a/b",
      "secrets/.hidden",
      "./loge.yaml",
      "secrets//admin.pass",
      "LOGE.YAML",
      "",
    ]) {
      expect(pathProblem(p), p).toBeTypeOf("string");
      const to = tmp();
      const msg = refusal(() => importBundle(to, craft({}, { "loge.yaml": b64(YAML), [p]: b64("x") })));
      expect(msg, p).toMatch(/nothing was imported/);
      expect(readdirSync(to), p).toEqual([]);
    }
    for (const p of ["loge.yaml", "state.json", "panel.db", "secrets/admin.pass", "secrets/acme-root.pem"])
      expect(pathProblem(p), p).toBeUndefined();
    expect(readdirSync(tmp())).toEqual([]);
  });

  it("refuses a bundle from a newer Loge, a bad format and files that are not a bundle", () => {
    const to = tmp();
    expect(refusal(() => importBundle(to, craft({ loge: "99.0.0" })))).toMatch(/written by Loge 99\.0\.0/);
    expect(refusal(() => importBundle(to, craft({}), { running: "0.1.9" }))).toMatch(/this is Loge 0\.1\.9/);
    expect(refusal(() => importBundle(to, craft({ loge: undefined })))).toMatch(/which Loge version/);
    expect(refusal(() => importBundle(to, craft({ loge: "latest" })))).toMatch(/which Loge version/);
    expect(refusal(() => importBundle(to, craft({ format: 2 })))).toMatch(/bundle format 2.*reads format 1/);
    expect(refusal(() => importBundle(to, craft({ format: "1" })))).toMatch(/bundle format "1"/);
    expect(refusal(() => importBundle(to, craft({ format: undefined })))).toMatch(/bundle format none/);
    expect(refusal(() => importBundle(to, craft({ files: undefined })))).toMatch(/holds no files/);
    expect(refusal(() => importBundle(to, craft({}, {})))).toMatch(/no loge\.yaml/);
    expect(refusal(() => importBundle(to, craft({}, { "loge.yaml": "not base64!" })))).toMatch(/not valid base64/);
    expect(refusal(() => importBundle(to, craft({}, { "loge.yaml": b64(YAML), "panel.db": b64("nope") })))).toMatch(
      /not a SQLite database/,
    );
    expect(refusal(() => importBundle(to, craft({}, { "loge.yaml": b64(YAML), "state.json": b64("[]") })))).toMatch(
      /not a JSON object/,
    );
    const plain = join(tmp(), "plain.json");
    writeFileSync(plain, "{}");
    expect(refusal(() => importBundle(to, plain))).toMatch(/not a Loge export/);
    const list = join(tmp(), "list.json.gz");
    writeFileSync(list, gzipSync("[]"));
    expect(refusal(() => importBundle(to, list))).toMatch(/not a Loge export/);
    expect(refusal(() => importBundle(to, join(to, "missing.json.gz")))).toMatch(/no file at/);
    expect(readdirSync(to)).toEqual([]);
    // an older or equal version is fine
    expect(readBundle(craft({ loge: "0.1.0" })).bundle.loge).toBe("0.1.0");
    // one written by a pre-release, in it and in the release after it; not in the pre-release before it
    expect(readBundle(craft({ loge: "0.3.0-rc.1" }), "0.3.0-rc.1").bundle.loge).toBe("0.3.0-rc.1");
    expect(readBundle(craft({ loge: "0.3.0-rc.1" }), "0.3.0").bundle.loge).toBe("0.3.0-rc.1");
    expect(refusal(() => readBundle(craft({ loge: "0.3.0-rc.2" }), "0.3.0-rc.1"))).toMatch(
      /written by Loge 0\.3\.0-rc\.2/,
    );
    expect(refusal(() => readBundle(craft({ loge: "0.3.0-" }), "0.3.0"))).toMatch(/which Loge version/);
    // a later pre-release written with a leading zero is still later
    expect(refusal(() => readBundle(craft({ loge: "0.3.0-rc.01.9" }), "0.3.0-rc.1.2"))).toMatch(
      /written by Loge 0\.3\.0-rc\.01\.9/,
    );
    importBundle(to, craft());
    expect(readdirSync(to).sort()).toEqual(["loge.yaml", "secrets"]);
  });

  it("names the files loge.yaml points to that are neither in the bundle nor on this host", () => {
    const gone = join(tmp(), "gone", "admin.pass");
    const there = join(tmp(), "nas.pass");
    writeFileSync(there, "x\n");
    const to = tmp();
    const yaml = [
      "version: 1",
      `admin: { passwordFile: ${gone} }`,
      `storage: { nas: { type: smb, passwordFile: ${there} } }`,
      `sources: { debrid: { provider: x, keyFile: ${to}/secrets/debrid.key } }`,
    ].join("\n");
    const r = importBundle(to, craft({}, { "loge.yaml": b64(yaml), "secrets/debrid.key": b64("k\n") }));
    expect(r.missing).toEqual([gone]);
  });
});

const copies = (dir: string) => readdirSync(join(dir, "backup")).filter((n) => n.includes("before-import"));

describe("where an export goes", () => {
  const dir = realpathSync(tmp());
  const mounts = (...points: string[]) =>
    ["/", "/proc", "/etc/hosts", ...points]
      .map((p, i) => `${i} 1 0:1 / ${p.replaceAll(" ", "\\040")} rw - ext4 x rw`)
      .join("\n");
  const at = (points: string[], over = {}) => ({
    contained: true,
    main: true,
    mounts: () => mounts(...points),
    ...over,
  });

  it("is lost with the container unless a folder is mounted there", () => {
    expect(goesWithContainer(join(dir, "not-there", "x.json.gz"), at([]))).toBe(true);
    expect(goesWithContainer(dir, at([`${dir}-other`]))).toBe(true);
    expect(goesWithContainer(dir, at([dir]))).toBe(false);
    expect(goesWithContainer(join(dir, "new", "x.json.gz"), at([dir]))).toBe(false);
    mkdirSync(join(dir, "my backups"));
    expect(goesWithContainer(join(dir, "my backups"), at([join(dir, "my backups")]))).toBe(false);
    // a link out of the mounted folder
    symlinkSync(tmpdir(), join(dir, "link"));
    expect(goesWithContainer(join(dir, "link", "x"), at([dir]))).toBe(true);
  });

  it("is up to the user outside a container and with docker exec", () => {
    expect(goesWithContainer(dir, at([], { contained: false }))).toBe(false);
    expect(goesWithContainer(dir, at([], { main: false }))).toBe(false);
  });
});

describe("the settings an import replaces", () => {
  /** An install, and an export of another one. */
  function two() {
    const { dir, db } = install();
    const { path } = exportBundle(dir);
    db.close();
    const other = install("version: 1\n# the other install\n");
    other.db.close();
    writeFileSync(join(other.dir, "secrets", "radarr.apikey"), "only here\n");
    return { path, dir: other.dir };
  }

  it("are kept in backup/, and importing that file brings them back", () => {
    const { path, dir } = two();
    const before = tree(dir, ["backup", "state.json", "panel.db"]);
    const r = importBundle(dir, path, { force: true });
    expect(copies(dir)).toHaveLength(1);
    expect(r.previous).toEqual({ path: join(dir, "backup", copies(dir)[0] ?? ""), skipped: ["secrets/folder"] });
    const copy = r.previous?.path ?? "";
    expect(mode(copy)).toBe(0o600);
    expect(readBundle(copy).files.get("secrets/radarr.apikey")?.toString()).toBe("only here\n");
    expect(readFileSync(join(dir, "loge.yaml"), "utf8")).toBe(YAML);
    importBundle(dir, copy, { force: true });
    for (const f of ["loge.yaml", "secrets/admin.pass", "secrets/radarr.apikey"])
      expect(b64(readFileSync(join(dir, f), "utf8")), f).toBe(before[f]);
  });

  it("are not overwritten by a second import in the same minute", () => {
    vi.useFakeTimers({ now: new Date(2026, 10, 14, 9, 5), toFake: ["Date"] });
    try {
      const { path, dir } = two();
      const first = importBundle(dir, path, { force: true }).previous?.path ?? "";
      const second = importBundle(dir, path, { force: true }).previous?.path ?? "";
      expect(copies(dir)).toHaveLength(2);
      expect(readBundle(first).files.has("secrets/radarr.apikey")).toBe(true);
      expect(readBundle(second).files.has("secrets/radarr.apikey")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stay in place when they cannot be saved first", () => {
    for (const spoil of [
      (d: string) => writeFileSync(join(d, "panel.db"), "SQLite format 3\0 and then nothing"),
      (d: string) => {
        renameSync(join(d, "backup"), join(d, "elsewhere"));
        writeFileSync(join(d, "backup"), "a file, not a folder");
      },
    ]) {
      const { path, dir } = two();
      spoil(dir);
      const before = tree(dir);
      expect(refusal(() => importBundle(dir, path, { force: true }))).toMatch(/could not be saved first.*nothing was/);
      expect(tree(dir)).toEqual(before);
      expect(existsSync(join(dir, "run.lock"))).toBe(false);
    }
  });

  it("are named in the error when a failed import cannot put them back", () => {
    const { path, dir } = two();
    const rename = ((from: string, to: string) => {
      renameSync(from, to);
      if (!from.includes(".import-") && from.endsWith("secrets")) {
        mkdirSync(join(dir, "loge.yaml", "x"), { recursive: true }); // in the way of the old loge.yaml
        throw new Error("disk says no");
      }
    }) as typeof renameSync;
    let message = "";
    try {
      importBundle(dir, path, { force: true, rename });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(copies(dir)).toHaveLength(1);
    expect(message).toContain(
      `the settings from before the import are in ${join(dir, "backup", copies(dir)[0] ?? "")}`,
    );
  });

  it("are not saved when there is no install to replace", () => {
    const { path } = two();
    const fresh = tmp();
    mkdirSync(join(fresh, "secrets"));
    writeFileSync(join(fresh, "secrets", "panel.secret"), "of the new host\n");
    expect(importBundle(fresh, path).previous).toBeUndefined();
    expect(existsSync(join(fresh, "backup"))).toBe(false);
  });

  it("can be damaged ones: the copy is made and the message says what is wrong with it", async () => {
    const { path, dir } = two();
    writeFileSync(join(dir, "state.json"), '{"panel.setupDo');
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((m: string) => void lines.push(m));
    try {
      expect(await importCommand(dir, path, { force: true })).toBe(0);
      expect(lines.join("\n")).toMatch(/replaced are in .*before-import\.json\.gz; they were damaged.*state\.json/);
      lines.length = 0;
      expect(await importCommand(dir, path, { force: true })).toBe(0);
      expect(lines.join("\n")).toMatch(/"loge import .*before-import\.json\.gz --force" brings them back/);
    } finally {
      log.mockRestore();
    }
  });
});

describe("the daily backup", () => {
  const conf = (backup?: { keep?: number }) =>
    parseConfig({ version: 1, storage: { media: "/m", downloads: "/m/dl" }, ...(backup ? { backup } : {}) });
  const ctx = (dir: string, keep?: number) =>
    ({ config: conf(keep === undefined ? undefined : { keep }), store: new Store(dir) }) as unknown as Ctx;
  const day = (d: number) => new Date(2026, 10, d, 9, 5);
  const at = (d: number) => `loge-auto-${versions.loge}-202611${String(d).padStart(2, "0")}-0905.json.gz`;
  const list = (dir: string) => readdirSync(join(dir, "backup")).sort();
  const manual = "loge-0.1.0-20260101-0000.json.gz"; // what install() puts there

  it("is a bundle `loge import` takes, mode 0600; the last 7 stay", () => {
    const { dir, db } = install(); // the panel has its database open
    for (let d = 1; d <= 9; d++) backupJob(ctx(dir), day(d));
    db.close();
    expect(list(dir)).toEqual([manual, ...[3, 4, 5, 6, 7, 8, 9].map(at)]);
    const newest = join(dir, "backup", at(9));
    expect(mode(newest)).toBe(0o600);
    const to = join(tmp(), "data");
    importBundle(to, newest);
    expect(readFileSync(join(to, "secrets", "admin.pass"), "utf8")).toBe("correct horse\n");
  });

  it("deletes only the oldest daily ones, whatever else is in the folder", () => {
    const { dir, db } = install();
    db.close();
    const others = [
      manual,
      `loge-${versions.loge}-20260102-0000.json.gz`,
      `loge-${versions.loge}-20260102-0000-before-import.json.gz`,
      "loge-auto-notes.txt",
      `my-${at(1)}`,
      `${at(1)}.old`,
      "loge-auto-0.1.0-20260101-0000.json.gz.enc",
    ];
    for (const n of others) writeFileSync(join(dir, "backup", n), "mine");
    mkdirSync(join(dir, "backup", "loge-auto-0.1.0-20260101-0000.json.gz"));
    // names of older versions sort after newer ones; the time decides
    const old = ["9.9.9-20261101-0905", "0.2.0-20261104-0905", "0.10.0-20261103-0905", "0.2.0-rc.1-20261102-0905"];
    for (const n of old) writeFileSync(join(dir, "backup", `loge-auto-${n}.json.gz`), "auto");
    writeFileSync(join(dir, "backup", `${at(4)}.17.0a1b2c3d.tmp`), "left by a killed job");
    const r = backupJob(ctx(dir, 2), day(5));
    expect(list(dir)).toEqual(
      [...others, "loge-auto-0.1.0-20260101-0000.json.gz", "loge-auto-0.2.0-20261104-0905.json.gz", at(5)].sort(),
    );
    expect(r).toEqual({ status: "ok", detail: `kept 2 backups in ${join(dir, "backup")}, newest ${at(5)}` });
  });

  it("never deletes the one just made, also when the clock was ahead before", () => {
    const { dir, db } = install();
    db.close();
    for (const y of [2031, 2032]) backupJob(ctx(dir, 3), new Date(y, 0, 1));
    backupJob(ctx(dir, 3), day(1));
    backupJob(ctx(dir, 3), day(2));
    backupJob(ctx(dir, 3), day(3));
    expect(list(dir)).toEqual([manual, at(1), at(2), at(3)]);
    backupJob(ctx(dir, 1), day(4));
    expect(list(dir)).toEqual([manual, at(4)]);
  });

  it("fails on damaged settings and keeps the good backups", () => {
    const { dir, db } = install();
    db.close();
    backupJob(ctx(dir, 1), day(1));
    for (const [file, text, why] of [
      ["secrets/admin.pass", "", /admin\.pass is empty/],
      ["state.json", '{"sonarr.login": "hash of', /state\.json .* not a JSON object/],
      ["panel.db", "SQLite format 3\0 cut short", /panel\.db could not be copied/],
    ] as const) {
      const c = ctx(dir, 1);
      const good = readFileSync(join(dir, file));
      writeFileSync(join(dir, file), text);
      expect(() => backupJob(c, day(2)), file).toThrow(why);
      expect(list(dir), file).toEqual([manual, at(1)]);
      writeFileSync(join(dir, file), good);
    }
  });

  it("runs as a job, under the job's own run lock; keep: 0 switches it off", async () => {
    const job = (backup?: { keep?: number }) => jobs(conf(backup)).find((j) => j.id === "settings-backup");
    expect(job({ keep: 0 })).toBeUndefined();
    expect(job({})).toBeDefined();
    expect(() => conf({ keep: -1 })).toThrow(/backup\.keep/);
    const j = job();
    if (!j) throw new Error("no job");
    expect(j).toMatchObject({ everyMinutes: 1440, needs: [] });
    const { dir, db } = install("version: 1\nstorage: { media: /m, downloads: /m/dl }\n");
    db.close();
    const store = new Store(dir);
    const make = async () => ({ ...ctx(dir), container: () => undefined }) as unknown as Ctx;
    expect(await runJob(dir, store, j, () => {}, make)).toMatchObject({
      status: "ok",
      detail: expect.stringMatching(/^kept 1 backup in /),
    });
    expect(list(dir)).toHaveLength(2);
    // a disk that takes no more is a failed job
    renameSync(join(dir, "backup"), join(dir, "elsewhere"));
    writeFileSync(join(dir, "backup"), "");
    expect((await runJob(dir, store, j, () => {}, make)).status).toBe("failed");
    expect(existsSync(join(dir, "run.lock"))).toBe(false);
  });
});

describe("loge export / import as commands", () => {
  it("print paths and counts, never a secret, and use the exit codes of loge apply", async () => {
    const { dir, db } = install();
    db.close();
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((m: string) => void lines.push(m));
    const err = vi.spyOn(console, "error").mockImplementation((m: string) => void lines.push(m));
    try {
      const out = join(tmp(), "b.json.gz");
      expect(await exportCommand(dir, { out })).toBe(0);
      expect(lines[0]).toBe(`Wrote ${out} (loge.yaml, state.json, panel.db, 3 secrets).`);
      expect(lines.join("\n")).toMatch(/holds every secret/);
      const to = tmp();
      expect(await importCommand(to, out)).toBe(0);
      expect(lines.join("\n")).toMatch(/Now start Loge .* and press Apply\./);
      expect(await importCommand(to, out)).toBe(2);
      expect(await importCommand(to, undefined)).toBe(2);
      expect(await exportCommand(tmp())).toBe(2);
      const run = acquireRunLock(to, "panel apply");
      expect(await importCommand(to, out, { force: true })).toBe(3);
      expect(await exportCommand(to)).toBe(3);
      expect(lines.at(-1)).toMatch(/^panel apply is running since \d\d:\d\d; export again when it has finished$/);
      run.release();
      expect(await importCommand(to, out, { force: true })).toBe(0);
      const all = lines.join("\n");
      for (const secret of ["correct horse", "0123456789abcdef", "aiostreams.uuid"]) expect(all).not.toContain(secret);
    } finally {
      log.mockRestore();
      err.mockRestore();
    }
  });
});

describe("an encrypted backup", () => {
  const PASS = "three grey herons";
  const made = () => {
    const { dir, db } = install();
    db.close();
    return { dir, ...exportBundle(dir, undefined, new Date(2026, 10, 14, 9, 5), { passphrase: PASS }) };
  };

  it("shows nothing of what it holds, and gives the same files back with the passphrase", () => {
    const { dir, path } = made();
    expect(path).toBe(join(dir, "backup", `loge-${versions.loge}-20261114-0905.json.gz.enc`));
    expect(mode(path)).toBe(0o600);
    const raw = readFileSync(path);
    expect(raw.subarray(0, 10).toString()).toBe("LOGE-ENC1\n");
    expect(() => gunzipSync(raw.subarray(54))).toThrow();
    const plain = readBundle(exportBundle(dir).path).files;
    const { files } = readBundle(path, undefined, PASS);
    expect([...files.keys()]).toEqual([...plain.keys()]);
    for (const f of ["loge.yaml", "state.json", "secrets/admin.pass", "secrets/panel.secret"])
      expect(files.get(f)?.equals(plain.get(f) as Buffer), f).toBe(true);
    // the same settings and passphrase never give the same file
    expect(
      readFileSync(exportBundle(dir, undefined, undefined, { passphrase: PASS }).path).subarray(10, 38),
    ).not.toEqual(raw.subarray(10, 38));
  });

  it("refuses a wrong or missing passphrase and any damage, and changes nothing", () => {
    const { path } = made();
    const other = install("version: 1\n# the other install\n");
    other.db.close();
    const before = tree(other.dir);
    const raw = readFileSync(path);
    const no = (from: string | Buffer, passphrase?: string) =>
      refusal(() => importBundle(other.dir, from, { force: true, passphrase }));
    expect(no(path)).toMatch(/is encrypted; give its passphrase with --passphrase-file/);
    expect(no(path, "three grey heroes")).toMatch(/^wrong passphrase, or .* is damaged$/);
    // salt, nonce, tag, the first and the last byte of the data
    for (const at of [10, 26, 38, 54, raw.length - 1]) {
      const bad = Buffer.from(raw);
      bad[at] = (bad[at] ?? 0) ^ 1;
      expect(no(bad, PASS), `byte ${at}`).toMatch(/wrong passphrase, or the input is damaged/);
    }
    expect(no(raw.subarray(0, -1), PASS)).toMatch(/damaged/);
    expect(no(raw.subarray(0, 40), PASS)).toMatch(/cut short/);
    expect(no(Buffer.concat([Buffer.from("LOGE-ENC2\n"), raw.subarray(10)]), PASS)).toMatch(/use a newer Loge/);
    expect(no(exportBundle(made().dir).path, PASS)).toMatch(/not an encrypted export/);
    expect(tree(other.dir)).toEqual(before);
    importBundle(other.dir, path, { force: true, passphrase: PASS });
    expect(readFileSync(join(other.dir, "loge.yaml"), "utf8")).toBe(YAML);
  });

  it("can still be read: a file of version 1 as it was first written", () => {
    // scrypt N=2^16 r=8 p=2 and AES-256-GCM, made without src/backup-crypt.ts
    const salt = Buffer.alloc(16, 7);
    const nonce = Buffer.alloc(12, 9);
    const key = scryptSync(PASS, salt, 32, { N: 65536, r: 8, p: 2, maxmem: 2 ** 27 });
    const c = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from("LOGE-ENC1\n"));
    const sealed = Buffer.concat([c.update(readFileSync(craft())), c.final()]);
    const file = Buffer.concat([Buffer.from("LOGE-ENC1\n"), salt, nonce, c.getAuthTag(), sealed]);
    expect(readBundle(file, undefined, PASS).files.get("loge.yaml")?.toString()).toBe(YAML);
  });

  it("wants a passphrase of 12 characters or more, from a file with one line", () => {
    const { dir, db } = install();
    db.close();
    const before = tree(dir);
    expect(refusal(() => exportBundle(dir, undefined, undefined, { passphrase: "elevenchars" }))).toMatch(
      /at least 12/,
    );
    expect(refusal(() => exportBundle(dir, undefined, undefined, { passphrase: "" }))).toMatch(/at least 12/);
    expect(tree(dir)).toEqual(before);
    const file = join(tmp(), "pass");
    const read = (b: string | Buffer) => {
      writeFileSync(file, b);
      return readPassphrase(file);
    };
    expect(read(`${PASS}\n`)).toBe(PASS);
    expect(read(`\ufeff${PASS}\r\n`)).toBe(PASS);
    expect(read("zwo\u0308lf Störche")).toBe("zwölf Störche");
    for (const [b, why] of [
      ["", /is empty/],
      [" \n", /is empty/],
      ["my secret line\nanother\n", /one line/],
      ["x".repeat(2000), /one line/],
      [Buffer.from([0x1f, 0x8b, 0x08, 0xff]), /not text/],
    ] as const) {
      const msg = refusal(() => read(b));
      expect(msg).toMatch(why);
      expect(msg).not.toContain("my secret");
    }
    expect(refusal(() => readPassphrase(join(file, "none")))).toMatch(/cannot read the passphrase file .*ENOTDIR/);
  });
});

describe("the whole way through the command line", () => {
  const main = new URL("../src/main.ts", import.meta.url).pathname;
  const loge = (args: string[], input: Buffer | string = "") => {
    const r = spawnSync(process.execPath, [main, ...args], { input });
    return { code: r.status, out: r.stdout, text: r.stdout.toString(), err: r.stderr.toString() };
  };
  const same = (a: string, b: string) => {
    for (const f of ["loge.yaml", "secrets/admin.pass", "secrets/sonarr.apikey", "secrets/panel.secret"])
      expect(readFileSync(join(b, f)).equals(readFileSync(join(a, f))), f).toBe(true);
  };

  it("export to stdout, import from stdin: only the bundle is on stdout", () => {
    const { dir, db } = install();
    db.close();
    const e = loge(["export", "--out", "-", "--data", dir]);
    expect(e.code).toBe(0);
    expect((JSON.parse(gunzipSync(e.out).toString()) as Bundle).format).toBe(1);
    expect(e.err).toMatch(/Wrote the backup to stdout \(loge\.yaml, state\.json, panel\.db, 3 secrets\)/);
    expect(e.err).toMatch(/holds every secret/);
    expect(readdirSync(join(dir, "backup"))).toEqual(["loge-0.1.0-20260101-0000.json.gz"]);
    const to = join(tmp(), "data");
    expect(loge(["import", "-", "--data", to], e.out).code).toBe(0);
    same(dir, to);
    // a download that broke off, and none at all
    const other = join(tmp(), "data");
    const cut = loge(["import", "-", "--data", other], e.out.subarray(0, 300));
    expect([cut.code, cut.err]).toEqual([
      2,
      expect.stringMatching(/the input is not a Loge export, or not a whole one/),
    ]);
    const none = loge(["import", "-", "--data", other]);
    expect([none.code, none.err]).toEqual([2, expect.stringMatching(/no bundle on stdin.*docker run -i/)]);
    expect(existsSync(other)).toBe(false);
    // nothing to export: nothing on stdout either
    const empty = loge(["export", "--out", "-", "--data", tmp()]);
    expect([empty.code, empty.text]).toEqual([2, ""]);
  });

  it("the same encrypted, and with the wrong passphrase", () => {
    const { dir, db } = install();
    db.close();
    const pass = join(tmp(), "pass");
    writeFileSync(pass, "three grey herons\n");
    const wrong = join(tmp(), "wrong");
    writeFileSync(wrong, "three grey heroes\n");
    const e = loge(["export", "--out", "-", "--passphrase-file", pass, "--data", dir]);
    expect(e.code).toBe(0);
    expect(e.out.subarray(0, 10).toString()).toBe("LOGE-ENC1\n");
    expect(e.err).toMatch(/is encrypted/);
    const to = join(tmp(), "data");
    const no = loge(["import", "-", "--passphrase-file", wrong, "--data", to], e.out);
    expect([no.code, no.text, no.err]).toEqual([2, "", expect.stringMatching(/^wrong passphrase/)]);
    expect(existsSync(to)).toBe(false);
    const yes = loge(["import", "-", "--passphrase-file", pass, "--data", to], e.out);
    expect(yes.code).toBe(0);
    same(dir, to);
    for (const t of [e.err, no.err, yes.text, yes.err]) expect(t).not.toMatch(/three grey|correct horse/);
  });

  it("refuses more on stdin than a bundle may hold", async () => {
    const parts = async function* () {
      for (let i = 0; i < 3; i++) yield Buffer.alloc(10);
    };
    expect(await readAll(parts(), 30)).toHaveLength(30);
    await expect(readAll(parts(), 29)).rejects.toThrow(BackupError);
  });

  it("writes no bundle to a terminal and waits for none from one", async () => {
    const { dir, db } = install();
    db.close();
    const lines: string[] = [];
    const err = vi.spyOn(console, "error").mockImplementation((m: string) => void lines.push(m));
    const was = [process.stdout.isTTY, process.stdin.isTTY] as const;
    try {
      process.stdout.isTTY = process.stdin.isTTY = true;
      expect(await exportCommand(dir, { out: "-" })).toBe(2);
      expect(await importCommand(tmp(), "-")).toBe(2);
    } finally {
      [process.stdout.isTTY, process.stdin.isTTY] = was;
      err.mockRestore();
    }
    expect(lines).toEqual([
      expect.stringMatching(/^stdout is a terminal/),
      expect.stringMatching(/^no bundle on stdin/),
    ]);
  });
});

describe("update copies of /data", () => {
  it("leave the export bundles in backup/ out, and a rollback does not delete them", async () => {
    const { dir, db } = install();
    db.close();
    const copy = join(dir, "update", "20261114");
    await backupData(dir, copy);
    expect(readdirSync(join(copy, "data")).sort()).not.toContain("backup");
    expect(readdirSync(join(copy, "data")).sort()).not.toContain("update");
    expect(existsSync(join(copy, "data", "loge.yaml"))).toBe(true);
    const later = exportBundle(dir).path; // made after the update
    writeFileSync(join(dir, "loge.yaml"), "version: 1\n# changed since\n");
    await restoreData(dir, copy);
    expect(readFileSync(join(dir, "loge.yaml"), "utf8")).toBe(YAML);
    expect(existsSync(later)).toBe(true);
    expect(existsSync(join(dir, "backup", "loge-0.1.0-20260101-0000.json.gz"))).toBe(true);
  });
});
