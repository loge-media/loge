// Loge Desktop's updates (src/desktop/update): whose releases it takes, the download, and the swap with its way back, on
// folders in place of the program and the data. Real packages: docs/desktop.md, "Checks".
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireInstance, instanceHeld, ownLoge, type Status } from "../src/desktop/control.ts";
import { download } from "../src/desktop/update/download.ts";
import { newest, Unsigned } from "../src/desktop/update/feed.ts";
import {
  announced,
  type Checking,
  checking,
  type Here,
  proves,
  record,
  takeTurn,
  toolComes,
  waitingFor,
} from "../src/desktop/update/handover.ts";
import {
  type Approved,
  files,
  type Journal,
  KEEP_MS,
  read,
  type Trial,
  wayBack,
  write,
} from "../src/desktop/update/journal.ts";
import { publicKey, verifySignature } from "../src/desktop/update/minisign.ts";
import { ACTION, cannotAsk } from "../src/desktop/update/polkit.ts";
import { type Install, NotAllowed, swapBack, swapIn, unchanged } from "../src/desktop/update/program.ts";
import { channelOf, compare, type Package, readRelease } from "../src/desktop/update/release.ts";
import { restoreSnapshot, takeSnapshot } from "../src/desktop/update/snapshot.ts";
import { type Parts, perform, SAY_MS } from "../src/desktop/update/tool.ts";
import { createUpdater, NotNow, type Updater } from "../src/desktop/update/updater.ts";
import { minisign, releaseServer, testKey, testRelease } from "./fakes/release.ts";

// takeSnapshot ends with the system's sync: on a busy CI runner one test of this file took over 5 s for it (2026-12-24)
vi.setConfig({ testTimeout: 30_000 });

const key = testKey();
let dir: string;
let server: Awaited<ReturnType<typeof releaseServer>>;
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "loge-update-")));
  server = await releaseServer();
});
afterEach(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const release = (version: string, o: Parameters<typeof testRelease>[3] = {}, by = key) => {
  const r = testRelease(server.base, version, by, o);
  server.releases.set(version, r);
  return r;
};

describe("signatures", () => {
  const data = Buffer.from("a manifest");
  // made with the minisign program itself (0.12): minisign -G -W; minisign -S -t "loge test" -m file
  const real = {
    pub: "RWQg45MZ2xL2LLPWwPfN01KYsKTrSF1GjpfKlCtuI2jZQ4RyydXAPjx8",
    file: Buffer.from("Loge test vector\n"),
    sig: `untrusted comment: signature from minisign secret key
RUQg45MZ2xL2LFc20eCRBm8BlcLWLODtNR0yGRuWumeNeO7qQA6ihZO7btQ7z3oasQwJ6T1zBl6sfDKUoZDnQWiStNQdKR8KyAI=
trusted comment: loge test
jWpGsQ1gsU66fD4IccpiDEh6ewFUXm/MVRDT6cmJZBgRf8rTIUMi//ze4TGfr79XvmyG6gxBcgMfjmPD1k2vDw==
`,
  };

  it("reads what the minisign program writes", () => {
    expect(verifySignature(real.file, real.sig, [real.pub])).toBe("loge test");
    expect(verifySignature(real.file, real.sig.replaceAll("\n", "\r\n"), [real.pub])).toBe("loge test");
    expect(() => verifySignature(Buffer.from("Loge test vector"), real.sig, [real.pub])).toThrow(/does not fit/);
  });

  it("takes one of several keys, for the change to a new one, and no other", () => {
    expect(verifySignature(data, minisign(data, key), [testKey().pub, key.pub])).toBe("test");
    expect(() => verifySignature(data, minisign(data, testKey()), [key.pub])).toThrow(/does not know/);
    expect(() => verifySignature(data, minisign(data, key), [])).toThrow(/no key/);
    // somebody else's key that calls itself by the known one's number
    const impostor = { ...testKey(), id: key.id };
    expect(() => verifySignature(data, minisign(data, impostor), [key.pub])).toThrow(/does not fit/);
  });

  it("with two keys, a signature by either one counts; by a third, or naming a key ID of neither, it does not", () => {
    const first = testKey();
    const second = testKey();
    const both = [first.pub, second.pub];
    expect(verifySignature(data, minisign(data, first), both)).toBe("test");
    expect(verifySignature(data, minisign(data, second), both)).toBe("test");
    expect(() => verifySignature(data, minisign(data, testKey()), both)).toThrow(/does not know/);
    // made by the first key, but naming a key ID that is not in the list
    expect(() => verifySignature(data, minisign(data, { ...first, id: testKey().id }), both)).toThrow(/does not know/);
    // made by the first key, but naming the second
    expect(() => verifySignature(data, minisign(data, { ...first, id: second.id }), both)).toThrow(/does not fit/);
  });

  it("refuses a changed file, comment or signature, and anything that is none", () => {
    const sig = minisign(data, key);
    expect(() => verifySignature(Buffer.from("A manifest"), sig, [key.pub])).toThrow(/does not fit/);
    expect(() => verifySignature(data, sig.replace("comment: test", "comment: best"), [key.pub])).toThrow(/comment/);
    for (const bad of ["", "404: Not Found", sig.split("\n").slice(0, 2).join("\n"), sig.replace("\nRU", "\nRV")])
      expect(() => verifySignature(data, bad, [key.pub])).toThrow();
    // the kind without a hash in between
    const [a, line = "", ...rest] = sig.split("\n");
    const old = Buffer.from(line, "base64");
    old.write("Ed");
    expect(() => verifySignature(data, [a, old.toString("base64"), ...rest].join("\n"), [key.pub])).toThrow(/unknown/);
    expect(() => publicKey("RWnonsense")).toThrow(/damaged/);
  });
});

describe("releases", () => {
  it("orders versions as semantic versioning does", () => {
    const sorted = ["1.0.0-alpha", "1.0.0-beta.2", "1.0.0-beta.10", "1.0.0", "1.0.1-beta.1", "1.2.0", "1.10.0"];
    expect([...sorted].reverse().sort(compare)).toEqual(sorted);
    expect(compare("1.0.0", "1.0.0")).toBe(0);
    // a number with leading zeros is that number, and what follows it still counts; nothing beyond 2^53 is rounded
    expect(compare("1.0.0-rc.01.9", "1.0.0-rc.1.2")).toBeGreaterThan(0);
    expect(compare("1.0.0-rc.1.2", "1.0.0-rc.01.9")).toBeLessThan(0);
    expect(compare("1.01.0", "1.1.0")).toBe(0);
    expect(compare("1.0.0-rc.9007199254740993", "1.0.0-rc.9007199254740992")).toBeGreaterThan(0);
    expect(compare("9007199254740993.0.0", "9007199254740992.0.0")).toBeGreaterThan(0);
    expect(() => compare("1.0", "1.0.0")).toThrow(/not a version/);
    expect(channelOf("1.0.0-beta.1")).toBe("beta");
  });

  it("a signature is not enough: no dry run, wrong channel, other tag, unsafe name or address", () => {
    const is = (more: Record<string, unknown>) => () => {
      const r = testRelease(server.base, "1.2.0", key, { more });
      return readRelease(r.manifest, r.signature ?? "", [key.pub]).package("windows-x64");
    };
    expect(is({})()?.file).toBe("loge-1.2.0-windows-x64.pkg");
    expect(is({ dryRun: true })).toThrow(/dry run/);
    expect(is({ dryRun: undefined })).toThrow(/dry run/);
    expect(is({ channel: "beta" })).toThrow(/channel/);
    expect(is({ tag: "v1.3.0" })).toThrow(/tag/);
    expect(is({ schema: 2 })).toThrow(/not a release/);
    const p = { edition: "desktop", target: "windows-x64", file: "a.exe", url: "https://example.org/a.exe", size: 1 };
    const sha256 = "0".repeat(64);
    expect(is({ packages: [{ ...p, sha256 }] })()?.size).toBe(1);
    expect(is({ packages: [{ ...p, sha256, file: "../a.exe" }] })).toThrow(/file/);
    expect(is({ packages: [{ ...p, sha256, url: "http://example.org/a.exe" }] })).toThrow(/https/);
    expect(is({ packages: [{ ...p, sha256: "abc" }] })).toThrow(/sha256/);
    expect(is({ packages: [{ ...p, sha256, size: 5e9 }] })).toThrow(/size/);
    expect(is({ packages: [] })()).toBeUndefined();
  });

  it("no release yet is no error; stable never gets a beta; beta gets the newest of both", async () => {
    const s = server.source([key.pub]);
    expect(await newest(s, "stable")).toBeUndefined();
    expect(await newest(s, "beta")).toBeUndefined();
    release("1.0.0");
    release("1.1.0-beta.2");
    release("1.1.0-beta.10");
    expect((await newest(s, "stable"))?.release.version).toBe("1.0.0");
    expect((await newest(s, "beta"))?.release.version).toBe("1.1.0-beta.10");
    release("1.1.0");
    expect((await newest(s, "beta"))?.release.version).toBe("1.1.0");
    // a beta handed out as the newest stable release
    server.releases.set("1.2.0", testRelease(server.base, "1.2.0-beta.1", key));
    await expect(newest(s, "stable")).rejects.toThrow(/is a beta/);
  });

  it("without a signature, or with somebody else's, a release is not offered", async () => {
    const s = server.source([key.pub]);
    const r = release("1.0.0");
    r.signature = undefined;
    await expect(newest(s, "stable")).rejects.toThrow(Unsigned);
    await expect(newest(s, "stable")).rejects.toThrow(/Loge 1\.0\.0 was published without a signature/);
    release("1.0.0", {}, testKey());
    await expect(newest(s, "stable")).rejects.toThrow(/does not know/);
    const changed = release("1.0.0");
    changed.manifest = Buffer.from(changed.manifest.toString().replace("1.0.0", "1.0.1"));
    await expect(newest(s, "stable")).rejects.toThrow(/does not fit/);
    // one that is still being signed does not hide the beta before it
    release("1.1.0-beta.1");
    release("1.1.0-beta.2").signature = undefined;
    expect((await newest(s, "beta"))?.release.version).toBe("1.1.0-beta.1");
  });

  it("with two keys a release signed with the second is offered, one signed with a third is not", async () => {
    const reserve = testKey();
    const s = server.source([key.pub, reserve.pub]);
    release("1.0.0", {}, reserve);
    expect((await newest(s, "stable"))?.release.version).toBe("1.0.0");
    expect((await newest(s, "beta"))?.release.version).toBe("1.0.0");
    release("1.1.0", {}, testKey());
    await expect(newest(s, "stable")).rejects.toThrow(/does not know/);
  });

  it("a release published without its signature does not hide the signed one before it", async () => {
    const s = server.source([key.pub]);
    release("1.0.0");
    release("1.1.0").signature = undefined;
    // "latest" is the unsigned one: the newest signed stable release from the list, and which one was left out
    expect(await newest(s, "stable")).toMatchObject({ release: { version: "1.0.0" }, unsigned: "1.1.0" });
    expect(await newest(s, "beta")).toMatchObject({ release: { version: "1.0.0" }, unsigned: "1.1.0" });
    // a beta before the unsigned stable release is not offered on stable; on beta the newest signed one is
    release("1.1.0-beta.1");
    expect(await newest(s, "stable")).toMatchObject({ release: { version: "1.0.0" }, unsigned: "1.1.0" });
    expect(await newest(s, "beta")).toMatchObject({ release: { version: "1.1.0-beta.1" }, unsigned: "1.1.0" });
    // without the list (GitHub's API refused, say) it stays at "not signed", never at an older one by guess
    server.hook.on = (req, res) => {
      if (req.url !== "/list") return false;
      res.writeHead(403).end();
      return true;
    };
    await expect(newest(s, "stable")).rejects.toThrow(Unsigned);
    server.hook.on = undefined;
    // what an unsigned "latest" names was never checked: a manifest of 1.0.0 there does not hide the signed 1.0.0, and the
    // page names the tag
    const wrong = release("1.2.0");
    wrong.manifest = server.releases.get("1.0.0")?.manifest as Buffer;
    wrong.signature = undefined;
    expect(await newest(s, "stable")).toMatchObject({ release: { version: "1.0.0" }, unsigned: "1.2.0" });
    server.releases.delete("1.2.0");
    // nothing signed in reach: "not signed", and nothing offered
    for (const v of ["1.0.0", "1.1.0-beta.1"]) (server.releases.get(v) as { signature?: string }).signature = undefined;
    await expect(newest(s, "stable")).rejects.toThrow(/Loge 1\.1\.0 was published without a signature/);
  });
});

describe("download", () => {
  const body = Buffer.from("0123456789".repeat(20_000));
  const pkgOf = (b = body) => {
    const r = release("1.0.0", { pkg: b });
    const p = readRelease(r.manifest, r.signature ?? "", [key.pub]).package("windows-x64");
    if (!p) throw new Error("no package");
    return p;
  };
  const signal = new AbortController().signal;

  it("goes on after a cut connection, and takes only what was signed", async () => {
    const p = pkgOf();
    const path = join(dir, "p");
    server.hook.on = (_req, res) => {
      res.writeHead(200, { "Content-Length": body.length });
      res.write(body.subarray(0, 50_000));
      setTimeout(() => res.destroy(), 50);
      return true;
    };
    await expect(download(p, path, { signal })).rejects.toThrow();
    expect(statSync(`${path}.part`).size).toBe(50_000);
    server.hook.on = undefined;
    await download(p, path, { signal });
    expect(server.asked.at(-1)).toMatch(/ bytes=50000-$/);
    expect(readFileSync(path).equals(body)).toBe(true);
    // there already: not asked for again
    const n = server.asked.length;
    await download(p, path, { signal });
    expect(server.asked.length).toBe(n);
  });

  it("throws away a package that was changed, is longer, or whose start was of another file", async () => {
    const p = pkgOf();
    const path = join(dir, "p");
    const r = server.releases.get("1.0.0");
    if (!r) throw new Error();
    const evil = Buffer.from(body);
    evil[100] = 0;
    r.pkg = evil;
    await expect(download(p, path, { signal })).rejects.toThrow(/not the one its release was signed for/);
    expect(existsSync(path) || existsSync(`${path}.part`)).toBe(false);
    r.pkg = Buffer.concat([body, Buffer.from("x")]);
    await expect(download(p, path, { signal })).rejects.toThrow(/larger/);
    r.pkg = body;
    writeFileSync(`${path}.part`, "zzz");
    await expect(download(p, path, { signal })).rejects.toThrow(/not the one/);
    await download(p, path, { signal });
    expect(existsSync(path)).toBe(true);
  });

  it("stops when told to, and when nothing comes any more", async () => {
    const p = pkgOf();
    server.hook.on = (_req, res) => {
      res.writeHead(200);
      res.write(body.subarray(0, 10));
      return true;
    };
    const stop = new AbortController();
    const run = download(p, join(dir, "a"), { signal: stop.signal, progress: () => stop.abort() });
    await expect(run).rejects.toThrow();
    await expect(download(p, join(dir, "b"), { signal, stallMs: 100 })).rejects.toThrow(/stopped/);
  });
});

/** Every file and folder with mode and content. */
function tree(root: string, skip: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (at: string, rel: string) => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip.includes(r)) continue;
      const p = join(at, e.name);
      if (e.isSymbolicLink()) out[r] = "link";
      else {
        const mode = (statSync(p).mode & 0o777).toString(8);
        out[r] = e.isDirectory() ? mode : `${mode} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`;
        if (e.isDirectory()) visit(p, r);
      }
    }
  };
  visit(root, "");
  return out;
}

function makeData(data: string) {
  mkdirSync(join(data, "jellyfin/data"), { recursive: true });
  mkdirSync(join(data, "secrets"), { recursive: true });
  chmodSync(join(data, "secrets"), 0o700);
  writeFileSync(join(data, "secrets/key"), "secret", { mode: 0o600 });
  writeFileSync(join(data, "loge.yaml"), "mode: streaming\n");
  writeFileSync(join(data, "jellyfin/data/library.db"), Buffer.alloc(100_000, 7));
  writeFileSync(join(data, "jellyfin/data/library.db-wal"), "wal");
  symlinkSync("nowhere", join(data, "jellyfin/link"));
  mkdirSync(join(data, "cache"));
  writeFileSync(join(data, "cache/large"), "x");
}

describe("the data", () => {
  it("comes back as it was, also when putting it back is cut short", async () => {
    const data = join(dir, "data");
    makeData(data);
    const before = tree(data, ["updates", "cache"]);
    const snap = join(data, "updates/snapshot");
    const spoil = () => {
      writeFileSync(join(data, "loge.yaml"), "mode: other\n");
      rmSync(join(data, "secrets"), { recursive: true });
      writeFileSync(join(data, "jellyfin/data/library.db"), "migrated");
      writeFileSync(join(data, "new-in-this-version"), "x");
    };
    await takeSnapshot(data, snap);
    expect(existsSync(join(snap, "cache"))).toBe(false);
    spoil();
    restoreSnapshot(data, snap, join(data, "updates/replaced"));
    expect(tree(data, ["updates", "cache"])).toEqual(before);
    expect(readFileSync(join(data, "updates/replaced/jellyfin/data/library.db"), "utf8")).toBe("migrated");
    // done: doing it again changes nothing
    restoreSnapshot(data, snap, join(data, "updates/replaced"));
    expect(tree(data, ["updates", "cache"])).toEqual(before);

    rmSync(join(data, "updates"), { recursive: true });
    await takeSnapshot(data, snap);
    spoil();
    // cut short in the middle of an entry: the new one is away, the old one is not back yet
    mkdirSync(join(data, "updates/replaced"));
    const { renameSync } = await import("node:fs");
    renameSync(join(data, "jellyfin"), join(data, "updates/replaced/jellyfin"));
    restoreSnapshot(data, snap, join(data, "updates/replaced"));
    expect(tree(data, ["updates", "cache"])).toEqual(before);
    expect(() => restoreSnapshot(data, join(dir, "none"), join(dir, "aside"))).toThrow(/no whole copy/);
  });
});

describe("an update", () => {
  const OLD = "1.0.0";
  const NEW = "1.1.0";
  let data: string;
  let program: string;
  let install: Install;
  let started: string[];
  /** what the program that was started does; it runs like the real one, after the tool has let go of the data folder */
  let onStart: (version: string) => void;
  const versionOf = (p: string) =>
    (JSON.parse(readFileSync(join(p, "app/versions.json"), "utf8")) as { loge: string }).loge;
  const makeProgram = (p: string, version: string) => {
    mkdirSync(join(p, "app"), { recursive: true });
    writeFileSync(join(p, "app/versions.json"), JSON.stringify({ loge: version }));
    return p;
  };
  const here = (version = OLD): Here & { build: string } => ({
    dataDir: data,
    logs: join(data, "logs"),
    version,
    build: "b",
    mode: "background",
    node: process.execPath,
    root: program,
  });
  const timing = { goneMs: 2000, signMs: 1500, beatMs: 1500, trialMs: 5000, pollMs: 20 };
  const parts = (over: Partial<Parts> = {}): Partial<Parts> => ({
    stage: (_i, _pkg, v, to) => {
      rmSync(to, { recursive: true, force: true });
      makeProgram(to, v);
    },
    start: () => {
      const v = versionOf(program);
      started.push(v);
      onStart(v);
      return () => false;
    },
    ...over,
  });
  const trial = (state: Trial["state"], reason?: string) =>
    write(files(data).trial, {
      version: NEW,
      build: "b",
      state,
      at: String(Math.random()),
      wait: [],
      ...(reason ? { reason } : {}),
    });

  beforeEach(() => {
    data = join(dir, "data");
    program = makeProgram(join(dir, "Loge"), OLD);
    makeData(data);
    install = { kind: "folder", path: program, target: "windows-x64" };
    started = [];
    onStart = (v) => {
      if (v !== NEW) return;
      // the new version changes the data in its first seconds
      writeFileSync(join(data, "loge.yaml"), "mode: streaming\nnew: true\n");
      writeFileSync(join(data, "jellyfin/data/library.db"), "migrated");
      trial("ok");
    };
  });

  const updater = (version = OLD, over: Partial<Parameters<typeof createUpdater>[0]> = {}): Updater =>
    createUpdater({
      dataDir: data,
      version,
      install,
      source: server.source([key.pub]),
      ...over,
    });

  /** Up to the moment the tool starts: found, downloaded, agreed to, and the launcher's journal. */
  async function agreed(
    from = OLD,
    to = NEW,
    by = key,
    over: Partial<Parameters<typeof createUpdater>[0]> = {},
  ): Promise<void> {
    release(to, {}, by);
    const u = updater(from, over);
    await u.check();
    await u.download();
    u.approve(false);
    expect(u.info().phase).toBe("agreed");
    await u.close();
    const a = read<Approved>(files(data).approved) as Approved;
    const work = join(files(data).dir, "program");
    const now = new Date().toISOString();
    write(files(data).journal, {
      kind: "update",
      phase: "preparing",
      from: a.from,
      to: a.to,
      at: now,
      since: now,
      target: "windows-x64",
      program: { kind: "folder", path: program },
      logs: join(data, "logs"),
      staged: join(work, "staged"),
      previous: join(work, `previous-${a.from}`),
      failed: join(work, "failed"),
      snapshot: join(files(data).dir, `before-${a.from}`),
      mode: "background",
      wait: [],
    } satisfies Journal);
  }
  /** The journal is not of a tool that was started this very moment. */
  const longAgo = () =>
    write(files(data).journal, {
      ...(read<Journal>(files(data).journal) as Journal),
      since: "2026-01-01T00:00:00.000Z",
    });
  /** The user chose the way back in the running version; the launcher's journal for it. */
  async function wantsBack(from: string): Promise<void> {
    const u = updater(from);
    u.back(false);
    await u.close();
    const now = new Date().toISOString();
    const way = read<Journal>(files(data).way) as Journal;
    write(files(data).journal, { ...way, kind: "back", phase: "preparing", at: now, since: now } satisfies Journal);
  }
  const go = (over: Partial<Parts> = {}) => perform(data, server.source([key.pub]), { parts: parts(over), timing });
  const contents = () => tree(data, ["updates", "cache", "instance.lock"]);

  it("replaces the program, keeps the data, and leaves a way back that restores both", async () => {
    const before = contents();
    await agreed();
    expect(await go()).toMatchObject({ phase: "confirmed", from: OLD, to: NEW });
    expect(started).toEqual([NEW]);
    expect(versionOf(program)).toBe(NEW);
    expect(readFileSync(join(data, "secrets/key"), "utf8")).toBe("secret");
    expect(existsSync(files(data).offer)).toBe(false);

    const u = updater(NEW);
    expect(u.info()).toMatchObject({ last: { result: "done", from: OLD, to: NEW }, back: { version: OLD } });
    u.dismiss();
    expect(u.info().last).toBeUndefined();
    u.back(false);
    await u.close();
    expect(read<Approved>(files(data).approved)).toMatchObject({ kind: "back", from: NEW, to: OLD });
    await wantsBack(NEW);
    expect(await go()).toMatchObject({ kind: "back", phase: "reverted" });
    expect(started).toEqual([NEW, OLD]);
    expect(versionOf(program)).toBe(OLD);
    expect(contents()).toEqual(before);
    const old = updater();
    expect(old.info()).toMatchObject({ last: { kind: "back", result: "done" } });
    // offered, but not loaded by itself again
    await old.check();
    expect(old.info()).toMatchObject({ phase: "offered", refused: expect.stringMatching(/you went back/) });
    await old.close();
  });

  it("a release signed with the second key the installed version ships goes all the way", async () => {
    const reserve = testKey();
    const source = server.source([key.pub, reserve.pub]);
    await agreed(OLD, NEW, reserve, { source });
    expect(await perform(data, source, { parts: parts(), timing })).toMatchObject({
      phase: "confirmed",
      from: OLD,
      to: NEW,
    });
    expect(versionOf(program)).toBe(NEW);
  });

  it("a release agreed to under a key the tool was not given changes nothing", async () => {
    const before = contents();
    const other = testKey();
    await agreed(OLD, NEW, other, { source: server.source([key.pub, other.pub]) });
    const j = await go();
    expect(j?.phase).toBe("aborted");
    expect(j?.reason).toMatch(/does not know/);
    expect(versionOf(program)).toBe(OLD);
    expect(contents()).toEqual(before);
  });

  it("the way back goes after a week, with what it needs", async () => {
    await agreed();
    await go();
    const f = files(data);
    expect(wayBack(data, NEW)?.version).toBe(OLD);
    expect(wayBack(data, NEW, Date.now() + KEEP_MS)).toBeUndefined();
    const j = read<Journal>(f.way) as Journal;
    expect(existsSync(j.snapshot) && existsSync(j.previous)).toBe(true);
    write(f.way, { ...j, since: new Date(Date.now() - KEEP_MS).toISOString() });
    await updater(NEW).close();
    expect(existsSync(f.way) || existsSync(j.snapshot) || existsSync(j.previous)).toBe(false);
  });

  for (const [what, start] of [
    ["says that it does not work", () => trial("failed", "jellyfin does not run with it")],
    ["gives no sign of life", () => {}],
    ["starts and stops answering", () => trial("running")],
  ] as const)
    it(`puts program and data back when the new version ${what}`, async () => {
      const before = contents();
      await agreed();
      const good = onStart;
      onStart = (v) => {
        good(v);
        rmSync(files(data).trial, { force: true });
        if (v === NEW) start();
      };
      expect(await go()).toMatchObject({ phase: "reverted" });
      expect(started).toEqual([NEW, OLD]);
      expect(versionOf(program)).toBe(OLD);
      expect(contents()).toEqual(before);
      // told once, and not tried again by itself
      const u = updater();
      expect(u.info()).toMatchObject({ last: { result: "reverted", to: NEW } });
      await u.check();
      expect(u.info()).toMatchObject({ phase: "offered", refused: expect.stringMatching(/./) });
      await u.close();
    });

  it("does not wait for a new version whose launcher ends with an error", async () => {
    await agreed();
    onStart = () => {};
    const from = Date.now();
    const j = await perform(data, server.source([key.pub]), {
      parts: parts({
        start: () => {
          started.push(versionOf(program));
          return () => true;
        },
      }),
      timing: { ...timing, signMs: 60_000 },
    });
    expect(j).toMatchObject({ phase: "reverted", reason: "it did not start" });
    expect(Date.now() - from).toBeLessThan(10_000);
    expect(versionOf(program)).toBe(OLD);
  });

  it("changes nothing when the release or its package was tampered with after it was agreed to", async () => {
    const before = contents();
    for (const spoil of [
      () =>
        writeFileSync(join(files(data).offer, `loge-${NEW}-windows-x64.pkg`), `package of ${NEW.replace("1", "2")}`),
      () =>
        writeFileSync(files(data).manifest, readFileSync(files(data).manifest, "utf8").replace("What is", "what is")),
      () => rmSync(files(data).signature),
      () => write(files(data).journal, { ...(read<Journal>(files(data).journal) as Journal), to: "1.2.0" }),
    ]) {
      await agreed();
      spoil();
      const j = await go();
      expect(j?.phase).toBe("aborted");
      expect(j?.reason).toBeTruthy();
      expect(versionOf(program)).toBe(OLD);
      expect(existsSync(files(data).approved)).toBe(false);
      expect(contents()).toEqual(before);
      rmSync(files(data).dir, { recursive: true });
    }
    expect(started).toEqual([OLD, OLD, OLD, OLD]);
  });

  it("the program comes fresh from the checked package, not from what lies unpacked, and names its version", async () => {
    await agreed();
    const j = read<Journal>(files(data).journal) as Journal;
    // the right version by its own word, but damaged
    makeProgram(j.staged, NEW);
    writeFileSync(join(j.staged, "app/main.ts"), "damaged");
    const seen: string[] = [];
    const stage: Parts["stage"] = (_i, pkg, v, to) => {
      seen.push(readFileSync(pkg, "utf8"));
      rmSync(to, { recursive: true, force: true });
      makeProgram(to, v);
    };
    expect(await go({ stage })).toMatchObject({ phase: "confirmed" });
    expect(seen).toEqual([`package of ${NEW}`]);
    expect(existsSync(join(program, "app/main.ts"))).toBe(false);

    await agreed(NEW, "1.2.0");
    const wrong = await go({ stage: (_i, _p, _v, to) => void makeProgram(to, "9.9.9") });
    expect(wrong).toMatchObject({ phase: "aborted", reason: expect.stringMatching(/does not hold/) });
    expect(versionOf(program)).toBe(NEW);
  });

  it("Linux without anybody to ask for the password: given up before anything is copied, and the old version opens", async () => {
    const before = contents();
    await agreed();
    let staged = false;
    const j = await go({
      asks: () => "Nothing on this computer can ask for your password now",
      stage: () => {
        staged = true;
      },
    });
    expect(j).toMatchObject({ phase: "aborted", reason: "Nothing on this computer can ask for your password now" });
    expect(staged).toBe(false);
    expect(existsSync((j as Journal).snapshot)).toBe(false);
    expect(versionOf(program)).toBe(OLD);
    expect(started).toEqual([OLD]);
    expect(contents()).toEqual(before);
    // not again by itself at the next start
    expect(existsSync(files(data).approved)).toBe(false);
    // the way back, too: the version that works stays
    await agreed();
    expect(await go()).toMatchObject({ phase: "confirmed" });
    await wantsBack(NEW);
    started = [];
    // also when the package's state cannot be read (dpkg-query failed): nothing was changed yet
    expect(
      await go({ asks: () => "Nothing on this computer can ask for your password now", unchanged: () => false }),
    ).toMatchObject({
      kind: "back",
      phase: "aborted",
      reason: "Nothing on this computer can ask for your password now",
    });
    expect(versionOf(program)).toBe(NEW);
    expect(started).toEqual([NEW]);
    expect(existsSync(files(data).approved)).toBe(false);
    expect(wayBack(data, NEW)?.version).toBe(OLD);
  });

  describe("the way back that is already open", () => {
    const NEXT = "1.2.0";
    const no = (what: string) => () => {
      throw new Error(what);
    };
    const cases: [string, () => Promise<Journal | undefined>, Journal["phase"]][] = [
      ["was not allowed", () => go({ swapIn: no("not allowed") }), "aborted"],
      ["found no room", () => go({ stage: no("there is not enough room on the disk") }), "aborted"],
      [
        "was changed after it was loaded",
        () => {
          writeFileSync(join(files(data).offer, `loge-${NEXT}-windows-x64.pkg`), "x");
          return go();
        },
        "aborted",
      ],
      [
        "was cut short before anything changed",
        async () => {
          longAgo();
          expect(takeTurn(here(NEW))).toBeUndefined();
          return read<Journal>(files(data).journal);
        },
        "aborted",
      ],
      [
        "was cut short in the swap",
        async () => {
          const f = files(data);
          const j = read<Journal>(f.journal) as Journal;
          await takeSnapshot(data, j.snapshot);
          write(f.journal, { ...j, phase: "swapping" });
          const { renameSync } = await import("node:fs");
          renameSync(program, j.previous);
          return go();
        },
        "reverted",
      ],
      [
        "did not work",
        () => {
          onStart = (v) => {
            if (v !== NEXT) return;
            writeFileSync(join(data, "loge.yaml"), "of the version that failed");
            write(files(data).trial, { version: NEXT, build: "b", state: "failed", at: "1", wait: [], reason: "no" });
          };
          return go();
        },
        "reverted",
      ],
    ];
    for (const [what, end, phase] of cases)
      it(`stays when the next update ${what}, and still restores program and data`, async () => {
        const before = contents();
        await agreed();
        await go();
        const middle = contents();
        await agreed(NEW, NEXT);
        expect(await end()).toMatchObject({ phase, from: NEW, to: NEXT });
        expect(versionOf(program)).toBe(NEW);
        expect(contents()).toEqual(middle);

        const u = updater(NEW);
        expect(u.info()).toMatchObject({ back: { version: OLD } });
        await u.close();
        await wantsBack(NEW);
        expect(await go()).toMatchObject({ kind: "back", phase: "reverted", from: OLD, to: NEW });
        expect(versionOf(program)).toBe(OLD);
        expect(contents()).toEqual(before);
        expect(existsSync(files(data).way)).toBe(false);
      });

    it("gives way to the next once that is confirmed", async () => {
      await agreed();
      await go();
      const first = read<Journal>(files(data).way) as Journal;
      const middle = contents();
      await agreed(NEW, NEXT);
      onStart = (v) =>
        v === NEXT && write(files(data).trial, { version: NEXT, build: "b", state: "ok", at: "1", wait: [] });
      expect(await go()).toMatchObject({ phase: "confirmed" });
      expect(existsSync(first.snapshot) || existsSync(first.previous)).toBe(false);
      expect(wayBack(data, NEXT)?.version).toBe(NEW);
      await wantsBack(NEXT);
      await go();
      expect(versionOf(program)).toBe(NEW);
      expect(contents()).toEqual(middle);
    });
  });

  for (const [what, wait] of [
    // the parent of a launcher whose window was killed
    ["was killed", () => 1],
    // or what has its number since
    ["seems to stay", () => process.pid],
  ] as const)
    it(`puts the old version back when the new one's window ${what}`, async () => {
      const before = contents();
      await agreed();
      const good = onStart;
      onStart = (v) => {
        good(v);
        if (v !== NEW) return;
        trial("failed", "jellyfin does not run with it");
        const f = files(data).trial;
        write(f, { ...(read<Trial>(f) as Trial), wait: [wait()] });
      };
      expect(await go()).toMatchObject({ phase: "reverted" });
      expect(started).toEqual([NEW, OLD]);
      expect(contents()).toEqual(before);
    });

  it("says why no Loge opens when the old version may not come back, and brings it back once it may", async () => {
    await agreed();
    const j = read<Journal>(files(data).journal) as Journal;
    const said: string[] = [];
    const refused: Partial<Parts> = {
      swapBack: () => {
        throw new NotAllowed("macOS said no.");
      },
      say: (m) => said.push(m),
    };
    write(files(data).journal, { ...j, mode: "window" });
    onStart = (v) => v === NEW && trial("failed", "jellyfin does not run with it");
    await expect(go(refused)).rejects.toThrow("macOS said no.");
    expect(read<Journal>(files(data).journal)).toMatchObject({ phase: "reverting" });
    const told = `Loge ${NEW} does not work here. macOS said no. Then open Loge again.`;
    expect(said).toEqual([told]);
    // the tool has ended without a result: a start right after it does not wait for it (#70)
    expect(read<Journal>(files(data).journal)?.left).toBeDefined();
    const from = Date.now();
    expect(toolComes(files(data))).toBe(false);
    expect(Date.now() - from).toBeLessThan(1000);
    // opened again without allowing it, while that dialog may still be open: no second one on top of it (#70)
    await expect(go(refused)).rejects.toThrow("macOS said no.");
    expect(said).toEqual([told]);
    // once it has gone by itself, the next refusal says it again
    const f = files(data).said;
    write(f, { ...(read<{ at: number }>(f) as { at: number }), at: Date.now() - SAY_MS - 1 });
    await expect(go(refused)).rejects.toThrow("macOS said no.");
    expect(said).toEqual([told, told]);
    expect(await go({ say: (m) => said.push(m) })).toMatchObject({ phase: "reverted" });
    expect(versionOf(program)).toBe(OLD);
    expect(said).toHaveLength(2);
  });

  it("says so when a failed swap may not be undone either, and undoes it once it may (#71)", async () => {
    const before = contents();
    await agreed();
    const j = read<Journal>(files(data).journal) as Journal;
    write(files(data).journal, { ...j, mode: "window" });
    const said: string[] = [];
    await expect(
      go({
        swapIn: () => {
          throw new Error("the copy broke off");
        },
        swapBack: () => {
          throw new NotAllowed("macOS said no.");
        },
        say: (m) => said.push(m),
      }),
    ).rejects.toThrow("macOS said no.");
    expect(said).toEqual([
      `Loge ${NEW} could not be installed, and Loge ${OLD} could not be put back yet. macOS said no. Then open Loge again.`,
    ]);
    expect(read<Journal>(files(data).journal)).toMatchObject({ phase: "swapping" });
    // opened again, still not allowed: the same refusal, in other words now ("does not work here"), is not said twice
    await expect(
      go({
        swapBack: () => {
          throw new NotAllowed("macOS said no.");
        },
        say: (m) => said.push(m),
      }),
    ).rejects.toThrow("macOS said no.");
    expect(said).toHaveLength(1);
    expect(await go({ say: (m) => said.push(m) })).toMatchObject({ phase: "reverted" });
    expect(versionOf(program)).toBe(OLD);
    expect(contents()).toEqual(before);
    expect(said).toHaveLength(1);
  });

  it("a dialog that could not be shown is shown at the next start (#70)", async () => {
    await agreed();
    const j = read<Journal>(files(data).journal) as Journal;
    write(files(data).journal, { ...j, mode: "window" });
    onStart = (v) => v === NEW && trial("failed", "jellyfin does not run with it");
    const no = () => {
      throw new NotAllowed("macOS said no.");
    };
    await expect(
      go({
        swapBack: no,
        say: () => {
          throw new Error("osascript is not there");
        },
      }),
    ).rejects.toThrow("osascript is not there");
    const said: string[] = [];
    await expect(go({ swapBack: no, say: (m) => said.push(m) })).rejects.toThrow("macOS said no.");
    expect(said).toHaveLength(1);
  });

  it("waits for a window that seems to stay only once, also when the way back is refused (#87)", async () => {
    await agreed();
    const refused: Partial<Parts> = {
      swapBack: () => {
        throw new NotAllowed("macOS said no.");
      },
      say: () => {},
    };
    onStart = (v) => {
      if (v !== NEW) return;
      trial("failed", "jellyfin does not run with it");
      const f = files(data).trial;
      // what has the window's number by now: this very process, which does not go away
      write(f, { ...(read<Trial>(f) as Trial), wait: [process.pid] });
    };
    let from = Date.now();
    await expect(go(refused)).rejects.toThrow("macOS said no.");
    expect(Date.now() - from).toBeGreaterThanOrEqual(timing.goneMs);
    expect(read<Trial>(files(data).trial)?.wait).toEqual([]);
    expect(read<Journal>(files(data).journal)).toMatchObject({ phase: "reverting", wait: [] });
    // opened again without allowing it: no second wait
    from = Date.now();
    await expect(go(refused)).rejects.toThrow("macOS said no.");
    expect(Date.now() - from).toBeLessThan(timing.goneMs / 2);
    from = Date.now();
    expect(await go()).toMatchObject({ phase: "reverted" });
    expect(Date.now() - from).toBeLessThan(timing.goneMs / 2);
    expect(versionOf(program)).toBe(OLD);
  });

  it("a way back that is refused leaves the version that works, and is not asked for again at every start", async () => {
    await agreed();
    await go();
    started = [];
    const after = contents();
    await wantsBack(NEW);
    let asked = 0;
    const from = Date.now();
    const refused = () => {
      asked++;
      throw new Error("it was not allowed");
    };
    expect(await go({ swapBack: refused })).toMatchObject({
      kind: "back",
      phase: "aborted",
      reason: "it was not allowed",
    });
    // at once: it does not wait for the lock it holds itself
    expect(Date.now() - from).toBeLessThan(timing.goneMs / 2);
    expect(started).toEqual([NEW]);
    for (let n = 0; n < 3; n++) expect(takeTurn(here(NEW))).toBeUndefined();
    expect(asked).toBe(1);
    expect(versionOf(program)).toBe(NEW);
    expect(contents()).toEqual(after);
    const u = updater(NEW);
    expect(u.info()).toMatchObject({ last: { kind: "back", result: "aborted" }, back: { version: OLD } });
    await u.close();

    // the computer went down while it asked: once more, then it is over, too
    await wantsBack(NEW);
    write(files(data).journal, { ...(read<Journal>(files(data).journal) as Journal), phase: "reverting" });
    expect(await go({ swapBack: refused })).toMatchObject({ phase: "aborted" });
    expect(takeTurn(here(NEW))).toBeUndefined();

    await wantsBack(NEW);
    expect(await go()).toMatchObject({ phase: "reverted" });
    expect(versionOf(program)).toBe(OLD);
  });

  it("a way back that stopped half way is no refusal: the next start goes on with it", async () => {
    const before = contents();
    await agreed();
    await go();
    await wantsBack(NEW);
    const half = (j: Journal) => {
      rmSync(j.program.path, { recursive: true });
      throw new Error("the disk is gone");
    };
    await expect(go({ swapBack: half })).rejects.toThrow(/disk/);
    expect(read<Journal>(files(data).journal)).toMatchObject({ phase: "reverting" });
    expect(await go()).toMatchObject({ phase: "reverted" });
    expect(versionOf(program)).toBe(OLD);
    expect(contents()).toEqual(before);
  });

  it("the program that is there stays in its place when the old one cannot take it", async () => {
    await agreed();
    await go();
    const way = read<Journal>(files(data).way) as Journal;
    // a folder cannot be renamed into itself
    const j = { ...way, previous: way.program.path, program: { ...way.program, path: join(way.program.path, "app") } };
    expect(() => swapBack({ ...j, failed: join(dir, "failed") })).toThrow();
    expect(versionOf(program)).toBe(NEW);
    expect(unchanged(way)).toBe(true);
  });

  it("a swap that fails, or is not allowed, leaves everything as it was and opens the old version", async () => {
    const before = contents();
    await agreed();
    const j = await go({
      swapIn: () => {
        throw new Error("the update was not allowed");
      },
    });
    expect(j).toMatchObject({ phase: "aborted", reason: "the update was not allowed" });
    expect(started).toEqual([OLD]);
    expect(contents()).toEqual(before);
    const u = updater();
    expect(u.info()).toMatchObject({ phase: "ready", last: { result: "aborted" } });
    await u.close();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "what an update that was cut short left and cannot be removed yet does not keep the next one away",
    async () => {
      await agreed();
      await go({
        stage: () => {
          throw new Error("cut short");
        },
      });
      const f = files(data);
      expect(read<Journal>(f.journal)).toMatchObject({ phase: "aborted" });
      // on a Mac a disk image that is still mounted: "Resource busy"
      const stuck = join(f.dir, "program/staged.app.image");
      mkdirSync(stuck, { recursive: true });
      writeFileSync(join(stuck, "x"), "");
      chmodSync(stuck, 0o500);
      try {
        const u = updater();
        await u.check();
        expect(u.info()).toMatchObject({ phase: "ready" });
        await u.close();
      } finally {
        chmodSync(stuck, 0o700);
      }
      const u = updater();
      await u.check();
      await u.close();
      expect(existsSync(stuck)).toBe(false);
    },
  );

  describe("on a Mac, where two apps change places in one step", () => {
    const app = (name: string) => join(dir, name);
    const make = (p: string, version: string) => makeProgram(join(p, "Contents/Resources"), version);
    const has = (p: string) => (existsSync(p) ? versionOf(join(p, "Contents/Resources")) : undefined);
    /** like renamex_np: there is no moment without the app, so a cut comes before it or after it */
    const both = (cut = false) =>
      vi.fn((a: string, b: string) => {
        renameSync(a, app("x"));
        renameSync(b, a);
        renameSync(app("x"), b);
        if (cut) throw new Error("power cut");
        return true;
      });
    const pkg = {} as Package;
    let j: Journal;
    beforeEach(() => {
      j = {
        from: OLD,
        to: NEW,
        program: { kind: "app", path: make(app("Loge.app"), OLD) && app("Loge.app") },
        staged: app("work/staged.app"),
        previous: app("work/previous.app"),
        failed: app("work/failed.app"),
      } as Journal;
      make(j.staged, NEW);
    });
    const left = () => readdirSync(app("work"));

    it("in and back", () => {
      const x = both();
      swapIn(j, "", pkg, x);
      expect([has(j.program.path), has(j.previous), has(j.staged)]).toEqual([NEW, OLD, undefined]);
      expect(unchanged(j)).toBe(true);
      swapBack(j, x);
      expect(x).toHaveBeenCalledTimes(2);
      expect(has(j.program.path)).toBe(OLD);
      expect(left()).toEqual([]);
      swapBack(j, x);
      expect(has(j.program.path)).toBe(OLD);
    });

    it("cut short right after the step in, the old app comes back", () => {
      expect(() => swapIn(j, "", pkg, both(true))).toThrow("power cut");
      expect([has(j.program.path), has(j.staged)]).toEqual([NEW, OLD]);
      swapBack(j, both());
      expect(has(j.program.path)).toBe(OLD);
      expect(left()).toEqual([]);
    });

    it("cut short right after the step back, it stays with the old app", () => {
      swapIn(j, "", pkg, both());
      expect(() => swapBack(j, both(true))).toThrow("power cut");
      expect([has(j.program.path), has(j.previous)]).toEqual([OLD, NEW]);
      // the way back has begun, so it is not given up as a refused one
      expect(unchanged(j)).toBe(false);
      swapBack(j, both());
      expect(has(j.program.path)).toBe(OLD);
      expect(left()).toEqual([]);
    });

    const root = process.platform === "win32" || process.getuid?.() === 0;
    const lock = (path: string, on: boolean) => chmodSync(join(path, "Contents/Resources/app"), on ? 0o500 : 0o700);
    for (const [how, swap] of [
      ["in one step", both()],
      ["with two renames", () => false],
    ] as const)
      it.skipIf(root)(`the old version opens with its data when the new app cannot be removed, ${how}`, async () => {
        const before = contents();
        const place = j.program.path;
        const at = () => has(place) as string;
        // the update twice: what the first one left must not keep the second one from its end
        for (let round = 0; round < 2; round++) {
          await agreed();
          const f = files(data);
          const old = read<Journal>(f.journal) as Journal;
          write(f.journal, {
            ...old,
            program: j.program,
            staged: `${old.staged}.app`,
            previous: `${old.previous}.app`,
            failed: `${old.failed}.app`,
          });
          started = [];
          const over: Partial<Parts> = {
            stage: (_i, _pkg, v, to) => void make(to, v),
            swapIn: (x, offer, p) => swapIn(x, offer, p, swap),
            swapBack: (x) => swapBack(x, swap),
            unchanged,
            start: () => {
              started.push(at());
              if (at() === NEW) {
                writeFileSync(join(data, "loge.yaml"), "new: true\n");
                lock(place, true);
                trial("failed", "it broke");
              }
              return () => false;
            },
          };
          expect(await go(over)).toMatchObject({ phase: "reverted", reason: "it broke" });
          expect(started).toEqual([NEW, OLD]);
          expect(at()).toBe(OLD);
          expect(contents()).toEqual(before);
          // the next start: nothing is left to do, and tidying up does not stand in its way
          expect(takeTurn(here())).toBeUndefined();
          const u = updater();
          await u.check();
          expect(u.info()).toMatchObject({ last: { result: "reverted" }, phase: "offered" });
          await u.close();
          rmSync(f.state, { force: true });
        }
        const work = join(files(data).dir, "program");
        const stuck = readdirSync(work);
        expect(stuck.length).toBeGreaterThan(0);
        for (const e of stuck) lock(join(work, e), false);
        await updater().close();
        expect(readdirSync(work)).toEqual([]);
      });

    it.skipIf(root)(
      "a way back that was cut short before the data goes on although the new app cannot go",
      async () => {
        await agreed();
        const f = files(data);
        const before = contents();
        const x = { ...(read<Journal>(f.journal) as Journal), ...j, phase: "reverting" } as Journal;
        await takeSnapshot(data, x.snapshot);
        writeFileSync(join(data, "loge.yaml"), "new: true\n");
        swapIn(x, "", pkg, both());
        lock(x.program.path, true);
        expect(() => swapBack(x, both(true))).toThrow("power cut");
        write(f.journal, x);
        expect(await go({ swapBack: (y) => swapBack(y, both()), start: () => () => false })).toMatchObject({
          phase: "reverted",
        });
        expect(contents()).toEqual(before);
        lock(x.previous, false);
      },
    );

    it("a disk that cannot do it gets the two renames", () => {
      const no = () => false;
      swapIn(j, "", pkg, no);
      expect([has(j.program.path), has(j.previous)]).toEqual([NEW, OLD]);
      swapBack(j, no);
      expect(has(j.program.path)).toBe(OLD);
      expect(left()).toEqual([]);
    });
  });

  it("goes back after a power cut in the middle of the swap, wherever it was", async () => {
    for (const cut of ["before", "between", "after"]) {
      const before = contents();
      await agreed();
      const f = files(data);
      const j = read<Journal>(f.journal) as Journal;
      await takeSnapshot(data, j.snapshot);
      makeProgram(j.staged, NEW);
      write(f.journal, { ...j, phase: "swapping" });
      const { renameSync } = await import("node:fs");
      if (cut !== "before") renameSync(program, j.previous);
      if (cut === "after") renameSync(j.staged, program);
      expect(await go()).toMatchObject({ phase: "reverted" });
      expect(versionOf(program)).toBe(OLD);
      expect(contents()).toEqual(before);
      rmSync(f.dir, { recursive: true });
    }
  });

  it("waits for another Loge in the data folder and gives up without touching anything", async () => {
    await agreed();
    const other = acquireInstance(data);
    const j = await go();
    other?.release();
    expect(j).toMatchObject({ phase: "aborted", reason: "another Loge is running" });
    expect(started).toEqual([]);
    expect(versionOf(program)).toBe(OLD);
  });

  it("only one at a time", async () => {
    await agreed();
    const other = acquireInstance(files(data).dir);
    expect(await go()).toBeUndefined();
    other?.release();
  });

  describe("the launcher", () => {
    it("starts nothing without consent, for another version, or while something is missing", async () => {
      expect(takeTurn(here())).toBeUndefined();
      await agreed();
      rmSync(files(data).journal);
      expect(takeTurn(here("1.0.5"))).toBeUndefined();
      expect(existsSync(files(data).approved)).toBe(false);
    });

    it("is the new version's first start, and settles it when the tool is gone", async () => {
      await agreed();
      const f = files(data);
      write(f.journal, { ...(read<Journal>(f.journal) as Journal), phase: "swapped" });
      expect(takeTurn(here(NEW))).toBe("trial");
      const r = record(here(NEW));
      r.beat(4711);
      expect(read<Trial>(f.trial)).toMatchObject({ state: "running", pid: 4711, version: NEW });
      expect(r.finish(undefined)).toBeUndefined();
      expect(read<Journal>(f.journal)?.phase).toBe("confirmed");
      expect(takeTurn(here(NEW))).toBeUndefined();
    });

    it("opened twice without the tool, both prove the new version and neither fails over the other", async () => {
      await agreed();
      const f = files(data);
      write(f.journal, { ...(read<Journal>(f.journal) as Journal), phase: "swapped" });
      const script = `const { record } = await import(${JSON.stringify(resolve("src/desktop/update/handover.ts"))});
        const r = record(JSON.parse(process.argv[1]));
        for (let i = 0; i < 150; i++) r.beat(i);
        r.finish(undefined);`;
      const one = () =>
        promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(here(NEW))]);
      await Promise.all([one(), one(), one()]);
      expect(read<Journal>(f.journal)?.phase).toBe("confirmed");
      // one that is slower and finds something wrong does not take back what is settled
      expect(record(here(NEW)).finish("it broke")).toBeUndefined();
      expect(read<Journal>(f.journal)?.phase).toBe("confirmed");
    });

    it("opened several times without the tool, only one brings the old version back", async () => {
      // the tool is copied from the program that runs, and really started
      const app = join(dir, "bundle/app");
      for (const e of ["src/desktop/update", "src/desktop/control.ts", "src/fsutil.ts"])
        cpSync(e, join(app, e), { recursive: true });
      writeFileSync(join(app, "package.json"), '{ "type": "module" }');
      writeFileSync(join(app, "update.json"), JSON.stringify(server.source([key.pub])));
      for (let round = 0; round < 3; round++) {
        await agreed();
        const f = files(data);
        const j = read<Journal>(f.journal) as Journal;
        await takeSnapshot(data, j.snapshot);
        mkdirSync(dirname(j.previous), { recursive: true });
        renameSync(program, j.previous);
        makeProgram(program, NEW);
        // no start afterwards: there is nothing to start in this program
        write(f.journal, { ...j, phase: "swapped" });
        const script = `const { record } = await import(${JSON.stringify(join(app, "src/desktop/update/handover.ts"))});
          const r = record(JSON.parse(process.argv[1]));
          console.log(JSON.stringify(r.finish("it broke")));`;
        const one = () =>
          promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(here(NEW))]);
        for (const { stdout } of await Promise.all([one(), one(), one(), one()]))
          expect(JSON.parse(stdout)).toMatchObject({ version: OLD });
        for (let i = 0; i < 100 && read<Journal>(f.journal)?.phase !== "reverted"; i++)
          await new Promise((r) => setTimeout(r, 100));
        expect(read<Journal>(f.journal)).toMatchObject({ phase: "reverted", reason: "it broke" });
        expect(versionOf(program)).toBe(OLD);
        for (let i = 0; i < 50 && instanceHeld(f.dir); i++) await new Promise((r) => setTimeout(r, 100));
        rmSync(f.state, { force: true });
      }
      // twelve programs started, on a machine that may be busy
    }, 30_000);

    it.skipIf(process.platform === "win32")("names its own window, also after that was killed", async () => {
      await agreed();
      const f = files(data);
      write(f.journal, { ...(read<Journal>(f.journal) as Journal), phase: "swapped" });
      const script = `const window = process.ppid;
        const { record } = await import(${JSON.stringify(resolve("src/desktop/update/handover.ts"))});
        process.kill(window, "SIGKILL");
        while (process.ppid === window) await new Promise((r) => setTimeout(r, 20));
        const r = record(JSON.parse(process.argv[1]));
        r.beat(window);`;
      const args = ["--input-type=module", "-e", script, JSON.stringify({ ...here(NEW), mode: "window" })];
      const window = `require("node:child_process").spawn(process.execPath, ${JSON.stringify(args)}, { detached: true });
        setInterval(() => {}, 1000);`;
      await promisify(execFile)(process.execPath, ["-e", window]).catch(() => {});
      await vi.waitFor(() => expect(existsSync(f.trial)).toBe(true), 10_000);
      const t = read<Trial>(f.trial) as Trial;
      expect(t.wait[1]).toBe(t.pid);
    });

    it("leaves the decision to the tool while that lives", async () => {
      await agreed();
      const f = files(data);
      write(f.journal, { ...(read<Journal>(f.journal) as Journal), phase: "swapped" });
      const tool = acquireInstance(f.dir);
      expect(takeTurn(here(NEW))).toBe("trial");
      expect(takeTurn(here(OLD))).toEqual({ version: NEW });
      expect(record(here(NEW)).finish("it broke")).toEqual({ version: OLD, back: true });
      expect(announced({ version: NEW })).toContain(`is being updated to ${NEW}`);
      expect(announced({ version: OLD, back: true })).toMatch(/goes back to .* as they were before the update/);
      expect(read<Trial>(f.trial)).toMatchObject({ state: "failed", reason: "it broke" });
      expect(read<Journal>(f.journal)?.phase).toBe("swapped");
      tool?.release();
    });

    it("opened several times at once, one of them prepares the tool, and the update runs once", async () => {
      // the launcher's part as it lies in a bundle, for the tool is copied from there
      const app = join(dir, "bundle/app");
      for (const f of ["src/desktop/update", "src/desktop/control.ts", "src/fsutil.ts"])
        cpSync(resolve(f), join(app, f), { recursive: true });
      writeFileSync(join(app, "package.json"), '{ "type": "module" }');
      writeFileSync(join(app, "update.json"), JSON.stringify(server.source([key.pub])));
      await agreed();
      await go();
      const u = updater(NEW);
      u.back(false);
      await u.close();
      const script = `const { takeTurn } = await import(${JSON.stringify(join(app, "src/desktop/update/handover.ts"))});
        while (Date.now() < Number(process.argv[1]));
        console.log(JSON.stringify(takeTurn(JSON.parse(process.argv[2])) ?? null));`;
      const at = String(Date.now() + 1500);
      const turns = await Promise.all(
        Array.from({ length: 5 }, () => {
          const args = ["--input-type=module", "-e", script, at, JSON.stringify(here(NEW))];
          return promisify(execFile)(process.execPath, args).then((r) => JSON.parse(r.stdout) as unknown);
        }),
      );
      expect(turns).toEqual(Array(5).fill({ version: OLD, back: true }));
      await expect.poll(() => read<Journal>(files(data).journal)?.phase, { timeout: 15_000 }).toBe("reverted");
      expect(versionOf(program)).toBe(OLD);
      expect(readFileSync(join(data, "logs/update.log"), "utf8").match(/: reverted/g)).toHaveLength(1);
    }, 40_000);

    it("one that was cut short before anything changed is not tried again by itself", async () => {
      await agreed();
      longAgo();
      expect(takeTurn(here())).toBeUndefined();
      expect(read<Journal>(files(data).journal)).toMatchObject({ phase: "aborted" });
      expect(existsSync(files(data).approved)).toBe(false);
    });

    it("an end of an earlier tool that lies ahead, after the clock went back, is no end of the one starting now", async () => {
      await agreed();
      const f = files(data);
      const now = Date.now();
      write(f.journal, {
        ...(read<Journal>(f.journal) as Journal),
        launched: new Date(now).toISOString(),
        left: new Date(now + 3_600_000).toISOString(),
      });
      const control = resolve("src/desktop/control.ts");
      const tool = spawn(process.execPath, [
        "--input-type=module",
        "-e",
        `const { acquireInstance } = await import(${JSON.stringify(control)});
         setTimeout(() => { acquireInstance(${JSON.stringify(f.dir)}); setInterval(() => {}, 1000); }, 700);`,
      ]);
      expect(toolComes(f)).toBe(true);
      tool.kill();
    });

    it("opened twice, it waits for the tool that is just starting instead of giving the update up", async () => {
      await agreed();
      const control = resolve("src/desktop/control.ts");
      const tool = spawn(process.execPath, [
        "--input-type=module",
        "-e",
        `const { acquireInstance } = await import(${JSON.stringify(control)});
         setTimeout(() => { acquireInstance(${JSON.stringify(files(data).dir)}); setInterval(() => {}, 1000); }, 700);`,
      ]);
      expect(takeTurn(here())).toEqual({ version: NEW });
      expect(read<Journal>(files(data).journal)).toMatchObject({ phase: "preparing" });
      tool.kill();
    });
  });
});

describe("the new version proves itself", () => {
  const status = (services: Record<string, string>, state: Status["state"] = "running"): Status => ({
    version: "1",
    build: "b",
    state,
    pid: 1,
    services,
  });
  const run = (answers: (t: number) => Status | undefined) => {
    let t = 0;
    return proves({
      status: async () => answers(t),
      now: () => t,
      pause: async () => {
        t += 1000;
      },
    });
  };
  const up = { jellyfin: "running", player: "running", aiostreams: "running" };

  it("when everything runs; AIOStreams may still load", async () => {
    expect(
      await run((t) => (t < 5000 ? status({ ...up, jellyfin: "starting" }, "starting") : status(up))),
    ).toBeUndefined();
    expect(await run(() => status({ ...up, aiostreams: "starting" }))).toBeUndefined();
    // one answer that is missing is a busy computer
    expect(await run((t) => (t < 3000 ? undefined : status(up)))).toBeUndefined();
  });
  it("not when it ends, a service gives up or never comes", async () => {
    expect(await run((t) => (t < 3000 ? status({}, "starting") : undefined))).toMatch(/ended/);
    expect(await run(() => status({ ...up, jellyfin: "failed" }))).toMatch(/^jellyfin/);
    expect(await run(() => status({ ...up, jellyfin: "starting" }))).toMatch(/in time/);
  });

  it("tells the window what it waits for, one thing after the other (#84)", async () => {
    const said: string[] = [];
    let t = 0;
    const answers = (n: number) =>
      n < 2000
        ? undefined
        : n < 4000
          ? status({}, "starting")
          : n < 6000
            ? status({ ...up, jellyfin: "starting" })
            : n < 8000
              ? status({ ...up, player: "starting" })
              : status(up);
    await proves({
      status: async () => answers(t),
      now: () => t,
      pause: async () => {
        t += 1000;
      },
      seen: (s) => said.push(waitingFor(s)),
    });
    expect([...new Set(said)]).toEqual([
      "Loge is starting",
      "Jellyfin is starting",
      "The player is starting",
      "Everything runs",
    ]);
    expect(waitingFor(status({ ...up, aiostreams: "starting" }))).toBe("AIOStreams is loading");
  });

  it("prints a line for the window when that changes, and every ten seconds besides", () => {
    const lines: Checking[] = [];
    let t = 1000;
    const show = checking({
      version: "1.1.0",
      from: "1.0.0",
      since: 1000,
      until: 1000 + 60_000,
      now: () => t,
      print: (l) => lines.push((JSON.parse(l) as { progress: Checking }).progress),
    });
    show("Loge is starting");
    t += 3000;
    show("Loge is starting");
    expect(lines).toHaveLength(1);
    show("Jellyfin is starting");
    t += 10_000;
    show("Jellyfin is starting");
    t += 60_000;
    show("Everything runs");
    expect(lines).toEqual([
      { version: "1.1.0", from: "1.0.0", elapsedMs: 0, leftMs: 60_000, waits: "Loge is starting" },
      { version: "1.1.0", from: "1.0.0", elapsedMs: 3000, leftMs: 57_000, waits: "Jellyfin is starting" },
      { version: "1.1.0", from: "1.0.0", elapsedMs: 13_000, leftMs: 47_000, waits: "Jellyfin is starting" },
      // never below nothing
      { version: "1.1.0", from: "1.0.0", elapsedMs: 73_000, leftMs: 0, waits: "Everything runs" },
    ]);
  });
});

describe("the window stops its own Loge only (#86)", () => {
  const running: Status = { version: "1.0.0", build: "b", state: "running", pid: 4242, services: {} };
  it("by its number and version, each one if given", () => {
    expect(ownLoge(running, {})).toBe(true);
    expect(ownLoge(running, { pid: 4242, version: "1.0.0" })).toBe(true);
    // the window of a version that did not work, closed after the old one came back
    expect(ownLoge(running, { pid: 4242, version: "1.1.0" })).toBe(false);
    expect(ownLoge(running, { version: "1.1.0" })).toBe(false);
    // one that was started again meanwhile
    expect(ownLoge(running, { pid: 77, version: "1.0.0" })).toBe(false);
  });
});

describe("in the running Loge", () => {
  const install: Install = { kind: "folder", path: "/nowhere/Loge", target: "windows-x64" };
  const make = (o: Partial<Parameters<typeof createUpdater>[0]> = {}) =>
    createUpdater({ dataDir: dir, version: "1.0.0", install, source: server.source([key.pub]), ...o });

  it("without a key it asks nobody and offers nothing", async () => {
    release("1.1.0");
    const u = make({ source: server.source([]) });
    await u.check();
    await u.download();
    expect(u.info()).toMatchObject({ trusted: false, phase: "new" });
    expect(u.info().offer).toBeUndefined();
    expect(server.asked).toEqual([]);
    expect(() => u.approve(false)).toThrow(/not ready/);
  });

  it("no release yet is up to date; an unsigned one is no offer and no failure, and the signed one before it is offered", async () => {
    const u = make();
    await u.check();
    expect(u.info()).toMatchObject({ phase: "current" });
    expect(u.info().problem).toBeUndefined();
    release("1.1.0").signature = undefined;
    await u.check();
    // the version here stays, and the page says why
    expect(u.info()).toMatchObject({ phase: "current", unsigned: "1.1.0" });
    expect(u.info().problem).toBeUndefined();
    expect(u.info().offer).toBeUndefined();
    expect(existsSync(files(dir).offer)).toBe(false);
    // a signed one between this version and the unsigned one, which stays "latest"
    server.releases.delete("1.1.0");
    release("1.0.5");
    release("1.1.0").signature = undefined;
    await u.check();
    expect(u.info()).toMatchObject({ phase: "offered", offer: { version: "1.0.5" }, unsigned: "1.1.0" });
    // once the unsigned one is signed after all, it is the offer
    release("1.1.0");
    await u.check();
    expect(u.info()).toMatchObject({ phase: "offered", offer: { version: "1.1.0" } });
    expect(u.info().unsigned).toBeUndefined();
    await u.close();
  });

  it("a release published without its signature keeps an offer that was found before, and its download", async () => {
    release("1.0.5");
    const u = make();
    await u.check();
    await u.download();
    expect(u.info()).toMatchObject({ phase: "ready", offer: { version: "1.0.5" } });
    // the list is not there: only "latest", which is the unsigned one
    server.hook.on = (req, res) => {
      if (req.url !== "/list") return false;
      res.writeHead(502).end();
      return true;
    };
    release("1.1.0").signature = undefined;
    await u.check();
    expect(u.info()).toMatchObject({ phase: "ready", offer: { version: "1.0.5" }, unsigned: "1.1.0" });
    expect(u.info().problem).toBeUndefined();
    server.hook.on = undefined;
    await u.close();
  });

  it("past a release without its signature a list that is behind takes no offer away, nor gives an older one", async () => {
    release("1.0.0");
    release("1.2.0");
    const u = make();
    await u.check();
    await u.download();
    expect(u.info()).toMatchObject({ phase: "ready", offer: { version: "1.2.0" } });
    // the list does not have 1.2.0 yet, nor what is newer
    const listed = (versions: string[]) => {
      server.hook.on = (req, res) => {
        if (req.url !== "/list") return false;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(versions.map((v) => ({ tag_name: `v${v}`, draft: false }))));
        return true;
      };
    };
    release("1.1.0");
    release("1.3.0").signature = undefined;
    listed(["1.3.0", "1.1.0"]);
    await u.check();
    expect(u.info()).toMatchObject({ phase: "ready", offer: { version: "1.2.0" }, unsigned: "1.3.0" });
    listed(["1.3.0", "1.0.0"]);
    await u.check();
    expect(u.info()).toMatchObject({ phase: "ready", offer: { version: "1.2.0" }, unsigned: "1.3.0" });
    server.hook.on = undefined;
    await u.close();
  });

  it("a beta that was downloaded is gone on stable, also when stable has only a release without its signature", async () => {
    const u = make();
    u.set({ channel: "beta" });
    release("1.1.0-beta.1");
    await u.check();
    await u.download();
    expect(u.info()).toMatchObject({ phase: "ready", offer: { version: "1.1.0-beta.1" } });
    release("1.1.0").signature = undefined;
    u.set({ channel: "stable" });
    await expect.poll(() => u.info().offer).toBeUndefined();
    expect(u.info()).toMatchObject({ unsigned: "1.1.0" });
    expect(() => u.approve(false)).toThrow(/not ready/);
    await u.close();
  });

  it("beta only when chosen; back on stable the beta is gone", async () => {
    release("1.0.0");
    release("1.1.0-beta.1");
    const u = make();
    await u.check();
    expect(u.info()).toMatchObject({ channel: "stable", phase: "current" });
    u.set({ channel: "beta" });
    await expect.poll(() => u.info().offer?.version).toBe("1.1.0-beta.1");
    expect(u.info().offer?.changes).toContain("What is new in 1.1.0-beta.1");
    u.set({ channel: "stable" });
    await expect.poll(() => u.info().offer).toBeUndefined();
    await u.close();
  });

  it("never offers an older or the same version", async () => {
    release("0.9.0");
    const u = make();
    await u.check();
    expect(u.info().offer).toBeUndefined();
    release("1.0.0");
    await u.check();
    expect(u.info().offer).toBeUndefined();
    await u.close();
  });

  it("Linux: says before Loge ends when nobody could ask for the password", async () => {
    release("1.1.0", { target: "linux-x64" });
    let no: string | undefined = "Nothing on this computer can ask for your password now";
    let asked = 0;
    const deb: Install = { kind: "deb", path: "/opt/loge-desktop", target: "linux-x64" };
    const u = make({
      install: deb,
      asks: () => {
        asked++;
        return no;
      },
    });
    await u.check();
    await u.download();
    expect(u.info()).toMatchObject({ phase: "ready" });
    expect(() => u.approve(true)).toThrow(NotNow);
    expect(() => u.approve(false)).toThrow(/can ask for your password/);
    expect(existsSync(files(dir).approved)).toBe(false);
    no = undefined;
    u.approve(false);
    expect(u.info()).toMatchObject({ phase: "agreed" });
    expect(asked).toBe(3);
    await u.close();
    // elsewhere it is not asked at all
    release("1.1.0");
    rmSync(files(dir).offer, { recursive: true, force: true });
    const other = make({
      asks: () => {
        throw new Error("asked");
      },
    });
    await other.check();
    await other.download();
    other.approve(false);
    await other.close();
  });

  it("shows what this computer cannot install, and does not download it", async () => {
    release("1.1.0");
    const u = make({ install: { ...install, cannot: "Not here." } });
    await u.check();
    await u.download();
    expect(u.info()).toMatchObject({ phase: "offered", cannot: "Not here." });
    expect(server.asked.some((a) => a.endsWith(".pkg"))).toBe(false);
    await u.close();
  });

  it("a cancelled download is no error and can go on; what is ready survives a restart, unless it was changed", async () => {
    release("1.1.0");
    let hold = true;
    server.hook.on = (req, res) => {
      if (!hold || !req.url?.endsWith(".pkg")) return false;
      res.writeHead(200);
      res.write("pack");
      return true;
    };
    const o = { install: { ...install, path: join(dir, "programs", "Loge") } };
    const u = make(o);
    await u.check();
    const run = u.download();
    await expect.poll(() => u.info().progress?.done).toBe(4);
    u.cancel();
    await run;
    expect(u.info()).toMatchObject({ phase: "offered" });
    expect(u.info().problem).toBeUndefined();
    hold = false;
    await u.download();
    expect(u.info()).toMatchObject({ phase: "ready" });
    await u.close();
    const again = make(o);
    expect(again.info()).toMatchObject({ phase: "ready", offer: { version: "1.1.0" } });
    await again.close();
    writeFileSync(files(dir).manifest, "{}");
    const changed = make(o);
    expect(changed.info().offer).toBeUndefined();
    expect(existsSync(files(dir).offer)).toBe(false);
    await changed.close();
  });
});

describe("the tool", () => {
  it("imports only what is copied with it (handover.ts)", () => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const m of readFileSync(file, "utf8").matchAll(/^(?:import|export)(?! type)[^;]*? from "([^"]+)";/gm)) {
        const from = m[1] ?? "";
        if (from.startsWith("node:")) continue;
        expect(from.startsWith("."), `${file} imports ${from}`).toBe(true);
        visit(resolve(dirname(file), from));
      }
    };
    for (const f of ["tool.ts", "root.ts"]) visit(resolve("src/desktop/update", f));
    const outside = [...seen]
      .map((f) => f.slice(resolve(".").length + 1))
      .filter((f) => !f.startsWith("src/desktop/update/"));
    expect(outside.sort()).toEqual(["src/desktop/control.ts", "src/fsutil.ts"]);
  });
});

describe("Linux: whether pkexec can ask for the password (polkit.ts)", () => {
  type Answer = { status: number; out?: string; err?: string };
  /** busctl's answers by method or property, and pkcheck's exit code */
  const system = (answers: Record<string, Answer>) => {
    const calls: string[][] = [];
    const run = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      const what = cmd === "pkcheck" ? "pkcheck" : (args.find((a) => a in answers) ?? "");
      const a = answers[what] ?? { status: 1, err: `no answer for ${cmd} ${what}` };
      return { ok: a.status === 0, status: a.status, out: a.out ?? "", err: a.err ?? "" };
    };
    return { run, calls };
  };
  const session = {
    GetSessionByPID: { status: 0, out: '{"type":"o","data":["/org/freedesktop/login1/session/_32"]}' },
    Id: { status: 0, out: '{"type":"s","data":"2"}' },
  };
  // pkcheck without -u: 2 "Authorization requires authentication"
  const password = { pkcheck: { status: 2, err: "Authorization requires authentication and -u wasn't passed." } };

  it("no password dialog in the session: said, and why", () => {
    // as busctl prints a method without an answer: nothing
    const b = system({ ...session, ...password, RegisterAuthenticationAgent: { status: 0, out: "" } });
    expect(cannotAsk({ run: b.run, pid: 4242 })).toMatch(/no polkit agent runs in your session/);
    // the session of this process, and the action of the package's policy
    expect(b.calls[0]).toContain("4242");
    expect(b.calls.find((c) => c[0] === "pkcheck")).toEqual(["pkcheck", "--action-id", ACTION, "--process", "4242"]);
    const register = b.calls.at(-1) as string[];
    expect(register).toEqual(expect.arrayContaining(["busctl", "--system", "unix-session", "session-id", "2"]));
  });

  it("the session has its agent: nothing to say", () => {
    const b = system({
      ...session,
      ...password,
      RegisterAuthenticationAgent: {
        status: 1,
        err: "Call failed: An authentication agent already exists for the given subject",
      },
    });
    expect(cannotAsk({ run: b.run })).toBeUndefined();
  });

  it("allowed without a password: no agent is needed, and none is looked for", () => {
    const b = system({ ...session, pkcheck: { status: 0 } });
    expect(cannotAsk({ run: b.run })).toBeUndefined();
    expect(b.calls.some((c) => c.includes("RegisterAuthenticationAgent"))).toBe(false);
  });

  it("'not allowed' to pkcheck is no answer: pkexec's details may allow it", () => {
    const b = system({ ...session, pkcheck: { status: 1, err: "Not authorized." } });
    expect(cannotAsk({ run: b.run })).toBeUndefined();
    expect(b.calls.some((c) => c.includes("RegisterAuthenticationAgent"))).toBe(false);
  });

  it("asks for 4 s at most in all, and what is late says nothing", () => {
    let t = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => t);
    const waits: number[] = [];
    const b = system({ ...session, ...password, RegisterAuthenticationAgent: { status: 0, out: "" } });
    const slow = (cmd: string, args: string[], ms?: number) => {
      waits.push(ms ?? 0);
      t += 1500;
      return b.run(cmd, args);
    };
    try {
      expect(cannotAsk({ run: slow })).toBeUndefined();
    } finally {
      now.mockRestore();
    }
    expect(waits[0]).toBe(4000);
    expect(waits.every((w) => w <= 4000)).toBe(true);
    expect(waits.slice(1).every((w, i) => w < (waits[i] as number))).toBe(true);
  });

  it("whatever cannot be told stops nothing: no busctl, no login session, no pkcheck, an answer of another kind", () => {
    expect(cannotAsk({ run: system({}).run })).toBeUndefined();
    const outside = system({ GetSessionByPID: { status: 1, err: "PID 7 does not belong to any known session" } });
    expect(cannotAsk({ run: outside.run })).toBeUndefined();
    expect(cannotAsk({ run: system({ ...session, Id: { status: 0, out: "nonsense" } }).run })).toBeUndefined();
    // pkcheck missing (spawn error) or ended otherwise
    expect(cannotAsk({ run: system({ ...session, pkcheck: { status: 4 } }).run })).toBeUndefined();
    const noBus = system({
      ...session,
      ...password,
      RegisterAuthenticationAgent: { status: 1, err: "Connection refused" },
    });
    expect(cannotAsk({ run: noBus.run })).toBeUndefined();
  });
});
