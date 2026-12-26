import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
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
  exportBundle,
  exportCommand,
  importBundle,
  importCommand,
  pathProblem,
  readBundle,
} from "../src/backup.ts";
import { versions } from "../src/catalog.ts";
import { acquireRunLock, LockedError } from "../src/lock.ts";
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
  "sonarr.login": "hash of the password set there",
  "stream.user": { uuid: "abc", hash: "config hash" },
  jobs: { favourites: { at: "2026-11-01T00:00:00.000Z", status: "ok" } },
};
const PORTABLE = '{\n  "panel.setupDone": true\n}\n';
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
    writeFileSync(join(other.dir, "panel.db-journal"), "left by a crash");
    mkdirSync(join(other.dir, ".import-killed", "new"), { recursive: true }); // an import that was killed
    const rest = tree(other.dir, ["loge.yaml", "state.json", "secrets", "panel.db", "panel.db-wal", "panel.db-shm"]);
    delete rest["panel.db-journal"];

    const r = importBundle(other.dir, path, { force: true });
    other.db.close();
    expect(r.replaced).toBe(true);
    expect(readFileSync(join(other.dir, "loge.yaml"), "utf8")).toBe(YAML);
    // no secret of the old install survives, nor its WAL or journal next to the new database
    expect(readdirSync(join(other.dir, "secrets")).sort()).toEqual(["admin.pass", "panel.secret", "sonarr.apikey"]);
    expect(readdirSync(other.dir).filter((n) => n.startsWith("panel.db"))).toEqual(["panel.db"]);
    expect(readdirSync(other.dir).filter((n) => n.startsWith(".import-"))).toEqual([]);
    const restored = new DatabaseSync(join(other.dir, "panel.db"));
    expect(restored.prepare("SELECT id, name, email FROM user").all()).toEqual([USER]);
    restored.close();
    // update copies, older bundles and the like are untouched
    expect(tree(other.dir, ["loge.yaml", "state.json", "secrets", "panel.db"])).toEqual(rest);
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
    importBundle(fresh, path);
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

describe("loge export / import as commands", () => {
  it("print paths and counts, never a secret, and use the exit codes of loge apply", () => {
    const { dir, db } = install();
    db.close();
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((m: string) => void lines.push(m));
    const err = vi.spyOn(console, "error").mockImplementation((m: string) => void lines.push(m));
    try {
      const out = join(tmp(), "b.json.gz");
      expect(exportCommand(dir, out)).toBe(0);
      expect(lines[0]).toBe(`Wrote ${out} (loge.yaml, state.json, panel.db, 3 secrets).`);
      expect(lines.join("\n")).toMatch(/holds every secret/);
      const to = tmp();
      expect(importCommand(to, out, false)).toBe(0);
      expect(lines.join("\n")).toMatch(/Now start Loge .* and press Apply\./);
      expect(importCommand(to, out, false)).toBe(2);
      expect(importCommand(to, undefined, false)).toBe(2);
      expect(exportCommand(tmp(), undefined)).toBe(2);
      const run = acquireRunLock(to, "panel apply");
      expect(importCommand(to, out, true)).toBe(3);
      expect(exportCommand(to, undefined)).toBe(3);
      expect(lines.at(-1)).toMatch(/^panel apply is running since \d\d:\d\d; export again when it has finished$/);
      run.release();
      expect(importCommand(to, out, true)).toBe(0);
      const all = lines.join("\n");
      for (const secret of ["correct horse", "0123456789abcdef", "aiostreams.uuid"]) expect(all).not.toContain(secret);
    } finally {
      log.mockRestore();
      err.mockRestore();
    }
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
