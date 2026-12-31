// The release: version rules, what a package's signature is read as, the manifest and checksums, and that the workflow
// keeps to the scripts. Synthetic packages only; the real builds are in .github/workflows/release.yml.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { buildName, releaseName, TARGETS } from "../scripts/desktop/names.ts";
import {
  type Commit,
  ciTags,
  digestOf,
  masterIsLatest,
  NOT_SIGNED,
  newer,
  newestImage,
  publishTags,
  unsignedFor,
} from "../scripts/release/image-tags.ts";
import {
  codesignStatus,
  debSignature,
  MANIFEST,
  type Manifest,
  NO_SOURCES,
  NOT_BUILT,
  NOTES,
  peSignature,
  SIGNATURE,
  SUMS,
  signatureProblem,
  unsignedTitle,
  verify,
} from "../scripts/release/manifest.ts";
import {
  assembleRelease,
  describe as describePackage,
  platformsFor,
  reasons,
  replaceable,
  versionFor,
} from "../scripts/release/release.ts";
import { draftProblems, keyProblem, summary } from "../scripts/release/sign-draft.ts";
import { type Components, groups, type NpmSources } from "../scripts/release/sources.ts";
import { publicKey } from "../src/desktop/update/minisign.ts";
import { readRelease, type Source } from "../src/desktop/update/release.ts";
import { minisign, testKey } from "./fakes/release.ts";

const V = "0.9.1";

/**
 * A Windows program's first bytes: PE32 (an NSIS installer is 32-bit) or PE32+ (Loge.exe), with or without a
 * certificate table, the PE header far from the start as in real programs.
 */
function pe(signed: boolean, plus = false, entries = 16, at = 4100): Buffer {
  const b = Buffer.alloc(at + 512);
  b.write("MZ", 0, "latin1");
  b.writeUInt32LE(at, 60);
  b.write("PE\0\0", at, "latin1");
  b.writeUInt16LE(plus ? 0x8664 : 0x14c, at + 4);
  const opt = at + 24;
  b.writeUInt16LE(plus ? 0x20b : 0x10b, opt);
  b.writeUInt32LE(entries, opt + (plus ? 108 : 92));
  // the fifth data directory (index 4) is the certificate table
  if (signed) {
    const dirs = opt + (plus ? 112 : 96);
    b.writeUInt32LE(0x8000, dirs + 32);
    b.writeUInt32LE(0x2000, dirs + 36);
  }
  return b;
}

/** An ar archive with the members of a .deb. */
function deb(members: string[]): Buffer {
  const parts = [Buffer.from("!<arch>\n", "latin1")];
  for (const m of members) {
    const body = Buffer.from(m === "debian-binary" ? "2.0\n" : `${m} contents!`);
    const h = `${m.padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(body.length).padEnd(10)}\`\n`;
    parts.push(Buffer.from(h, "latin1"), body, body.length % 2 ? Buffer.from("\n") : Buffer.alloc(0));
  }
  return Buffer.concat(parts);
}
const DEB = ["debian-binary", "control.tar.zst", "data.tar.zst"];

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "loge-release-test-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));
const file = (name: string, b: Buffer | string) => {
  const p = join(work, name);
  writeFileSync(p, b);
  return p;
};

describe("version", () => {
  it("a tag must be the version in versions.json, and only a pushed tag publishes", () => {
    expect(versionFor("refs/tags/v0.9.1", "push", V)).toEqual({
      version: V,
      tag: "v0.9.1",
      channel: "stable",
      publish: true,
    });
    expect(() => versionFor("refs/tags/v0.9.2", "push", V)).toThrow(/versions.json says 0.9.1/);
    // "Run workflow" with a tag chosen as its ref is still a dry run
    expect(versionFor("refs/tags/v0.9.1", "workflow_dispatch", V).publish).toBe(false);
    expect(versionFor("refs/heads/master", "push", V).publish).toBe(false);
    expect(versionFor("", "", V).publish).toBe(false);
    expect(versionFor("refs/tags/v1.0.0-beta.2", "push", "1.0.0-beta.2").channel).toBe("beta");
    expect(() => versionFor("refs/heads/x", "push", "1.0")).toThrow(/not a version/);
  });
  it("the desktop targets asked for, without spaces; an unknown one fails", () => {
    expect(platformsFor("linux-x64, macos-arm64 ,linux-x64")).toBe("linux-x64,macos-arm64");
    expect(platformsFor("")).toBe("");
    expect(() => platformsFor("linux-x64,macos-x64")).toThrow(/no such desktop target: macos-x64/);
  });
  it("a tag signs the Mac app whenever it can; a dry run only when asked", () => {
    const sign = (ref: string, event: string, ask?: string) => {
      const r = spawnSync(
        process.execPath,
        [
          "scripts/release/release.ts",
          "version",
          "--ref",
          ref,
          "--event",
          event,
          ...(ask ? ["--sign-macos", ask] : []),
        ],
        { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "" } },
      );
      expect(r.status, r.stderr).toBe(0);
      return /^sign=(.*)$/m.exec(r.stdout)?.[1];
    };
    const pinned = JSON.parse(readFileSync("versions.json", "utf8")).loge;
    expect(sign(`refs/tags/v${pinned}`, "push")).toBe("true");
    expect(sign("refs/heads/x", "workflow_dispatch")).toBe("false");
    expect(sign("refs/heads/x", "workflow_dispatch", "false")).toBe("false");
    expect(sign("refs/heads/x", "workflow_dispatch", "true")).toBe("true");
  });
});

describe("names", () => {
  it("the build's names keep the package revision; the release's need no escaping in a link", () => {
    for (const t of TARGETS) {
      expect(buildName(t, V)).toContain(`${V}+desktop1`);
      expect(releaseName(t, V)).toMatch(/^[A-Za-z0-9._-]+$/);
      expect(releaseName(t, V)).toContain(V);
      expect(releaseName(t, V)).toContain(t);
    }
    expect(new Set(TARGETS.map((t) => releaseName(t, V))).size).toBe(TARGETS.length);
  });
  it("build.ts names its packages through names.ts only", () => {
    const build = readFileSync("scripts/desktop/build.ts", "utf8");
    expect(build).not.toMatch(/\+desktop1/);
    expect(build.match(/buildName\("(linux-x64|macos-arm64|windows-x64)"/g)?.length).toBe(3);
  });
});

describe("signatures", () => {
  it("reads an Authenticode certificate table", () => {
    expect(peSignature(file("a.exe", pe(false))).status).toBe("unsigned");
    expect(peSignature(file("b.exe", pe(true))).status).toBe("signed");
    expect(peSignature(file("c64.exe", pe(false, true))).status).toBe("unsigned");
    expect(peSignature(file("d64.exe", pe(true, true))).status).toBe("signed");
    // fewer than five directories: there is no certificate table
    expect(peSignature(file("e.exe", pe(false, false, 4))).status).toBe("unsigned");
    expect(() => peSignature(file("f.exe", pe(true).subarray(0, 4100 + 100)))).toThrow(/cut off/);
    expect(() => peSignature(file("c.exe", "not a program at all, but long enough".repeat(4)))).toThrow(
      /not a Windows/,
    );
  });
  it("reads a dpkg-sig member of a .deb", () => {
    expect(debSignature(file("a.deb", deb(DEB))).status).toBe("unsigned");
    // members of odd length are padded; the next header must still be found
    expect(
      debSignature(file("o.deb", deb(["debian-binary", "control.tar", "data.tar.zst", "_gpgorigin"]))).status,
    ).toBe("signed");
    expect(() => debSignature(file("t.deb", deb(DEB).subarray(0, 8 + 30)))).toThrow(/not a .deb/);
    expect(() =>
      debSignature(file("b2.deb", Buffer.concat([deb(DEB).subarray(0, 8 + 58), Buffer.from("xx")]))),
    ).toThrow(/broken ar header/);
    expect(debSignature(file("b.deb", deb([...DEB, "_gpgbuilder"]))).status).toBe("signed");
    expect(() => debSignature(file("c.deb", deb(["control.tar.zst"])))).toThrow(/not a .deb/);
    expect(() => debSignature(file("d.deb", "PK\x03\x04"))).toThrow(/not a .deb/);
  });
  it("reads codesign's answer", () => {
    expect(codesignStatus("Executable=/x\nSignature=adhoc\nTeamIdentifier=not set").status).toBe("ad-hoc");
    // the team, never the holder's name: the manifest is public
    const signed = { status: "signed", detail: "Developer ID Application (ABCDE12345)" };
    expect(codesignStatus("Authority=Developer ID Application: Someone (ABCDE12345)\nAuthority=Apple Root CA")).toEqual(
      signed,
    );
    expect(
      codesignStatus("Authority=Developer ID Application: Some (Body) Else (ABCDE12345)\nTeamIdentifier=ABCDE12345"),
    ).toEqual(signed);
    expect(JSON.stringify(codesignStatus("Authority=Developer ID Application: Someone (ABCDE12345)"))).not.toMatch(
      /Someone/,
    );
    expect(() => codesignStatus("Authority=Developer ID Application: Someone\nTeamIdentifier=not set")).toThrow(/team/);
    expect(codesignStatus("/x: code object is not signed at all").status).toBe("unsigned");
    expect(() => codesignStatus("something else")).toThrow();
    // another kind of certificate: the error does not repeat the name
    expect(() =>
      codesignStatus("Authority=Apple Development: Someone (ABCDE12345)\nTeamIdentifier=ABCDE12345"),
    ).toThrow(/^(?![\s\S]*Someone)/);
  });
});

describe("assemble", () => {
  /** Two of three desktop packages, as two platform jobs would leave them. */
  async function stage(): Promise<string> {
    const stage = join(work, "in");
    const common = { version: V, gelato: "left out", smoke: "passed", builtOn: "test" } as const;
    await describePackage({
      ...common,
      target: "linux-x64",
      pkg: file("built.deb", deb(DEB)),
      out: join(stage, "desktop-linux-x64"),
    });
    await describePackage({
      ...common,
      target: "windows-x64",
      pkg: file("built.exe", pe(false)),
      out: join(stage, "desktop-windows-x64"),
    });
    return stage;
  }
  const args = (stage: string) => ({
    in: stage,
    out: join(work, "release"),
    version: V,
    commit: "0123456789abcdef",
    base: "https://example.invalid/releases",
    source: file("src.tar.gz", "source"),
    dockerPlatforms: ["linux/amd64"],
    missing: reasons(["linux-x64=success", "macos-arm64=failure", "windows-x64=success"], []),
    succeeded: ["linux-x64", "windows-x64"],
    requireSigned: false,
    attested: false,
    dryRun: true,
    changes: "- something changed",
  });
  const manifest = (): Manifest => JSON.parse(readFileSync(join(work, "release", MANIFEST), "utf8"));

  /** What sources.ts fetch leaves for the targets of stage(), as files with made-up contents. */
  function fetched(targets = ["linux-x64", "windows-x64"], drop?: string): string {
    const dir = join(work, "sources");
    mkdirSync(dir, { recursive: true });
    const read = (f: string) => JSON.parse(readFileSync(join("scripts/desktop", f), "utf8"));
    const list = groups(read("components.json") as Components, read("npm-sources.json") as NpmSources, targets, false)
      .filter((g) => g.component !== drop)
      .map((g) => {
        const name = `source-${g.component}-${g.version}.tar`;
        writeFileSync(join(dir, name), `source of ${g.component}`);
        const sha256 = createHash("sha256").update(`source of ${g.component}`).digest("hex");
        return { component: g.component, version: g.version, license: g.license, targets, file: name, size: 1, sha256 };
      });
    writeFileSync(join(dir, "sources.json"), JSON.stringify(list));
    return dir;
  }

  it("attaches the copyleft programs' sources, each checked, and lifts the blocker only then", async () => {
    await assembleRelease(args(await stage()));
    expect(manifest().sources).toEqual([]);
    expect(manifest().blockers).toEqual([NO_SOURCES]);
    expect(await verify(join(work, "release"))).toEqual([]);
    // without the blocker that says so, a release of Loge Desktop without sources does not check out
    const bare = { ...manifest(), blockers: [] };
    writeFileSync(join(work, "release", MANIFEST), JSON.stringify(bare));
    expect(await verify(join(work, "release"))).toContain(`${MANIFEST}: Loge Desktop packages without their sources`);

    await assembleRelease({ ...args(await stage()), sources: fetched() });
    const m = manifest();
    expect(m.blockers).toEqual([]);
    expect(m.sources.map((s) => s.component)).toEqual(["aiostreams", "ffmpeg", "jellyfin", "lightningcss"]);
    for (const s of m.sources) expect(s.url).toBe(`https://example.invalid/releases/download/v${V}/${s.file}`);
    expect(await verify(join(work, "release"))).toEqual([]);
    const notes = readFileSync(join(work, "release", NOTES), "utf8");
    expect(notes).toContain("Sources of the programs inside Loge Desktop");
    expect(notes).not.toContain("Open before this is published");

    // one missing, one changed after it was fetched, one fetched for fewer packages: no release
    rmSync(join(work, "sources"), { recursive: true });
    await expect(assembleRelease({ ...args(await stage()), sources: fetched(undefined, "ffmpeg") })).rejects.toThrow(
      /no source for ffmpeg/,
    );
    rmSync(join(work, "sources"), { recursive: true });
    const dir = fetched();
    writeFileSync(join(dir, readdirSync(dir).find((f) => f.startsWith("source-jellyfin-")) ?? ""), "something else");
    await expect(assembleRelease({ ...args(await stage()), sources: dir })).rejects.toThrow(/SHA-256/);
    rmSync(join(work, "sources"), { recursive: true });
    await expect(assembleRelease({ ...args(await stage()), sources: fetched(["linux-x64"]) })).rejects.toThrow(
      /without windows-x64/,
    );
  });

  it("lists only what is there, names what is not, and checks out", async () => {
    await assembleRelease(args(await stage()));
    const m = manifest();
    expect(m.packages.map((p) => p.id)).toEqual(["desktop-linux-x64", "desktop-windows-x64", "source"]);
    expect(m.dryRun).toBe(true);
    expect(m.links.latestManifest).toBe(`https://example.invalid/releases/latest/download/${MANIFEST}`);
    const linux = m.packages[0];
    expect(linux).toMatchObject({
      file: `loge-desktop_${V}_linux-x64.deb`,
      url: `https://example.invalid/releases/download/v${V}/loge-desktop_${V}_linux-x64.deb`,
      packageVersion: `${V}+desktop1`,
      signing: { status: "unsigned" },
      smoke: "passed",
      gelato: "left out",
    });
    const missing = Object.fromEntries(m.unavailable.map((u) => [u.id, u.reason]));
    expect(missing["desktop-macos-arm64"]).toMatch(/failed in this run/);
    expect(missing["server-docker"]).toBe("not pushed in this run");
    for (const n of NOT_BUILT) expect(missing[n.id]).toBe(n.reason);
    expect(await verify(join(work, "release"))).toEqual([]);

    const sums = readFileSync(join(work, "release", SUMS), "utf8");
    expect(sums).toMatch(new RegExp(`^[0-9a-f]{64} {2}loge-desktop_${V}_linux-x64.deb$`, "m"));
    expect(sums).toContain(MANIFEST);
    const notes = readFileSync(join(work, "release", NOTES), "utf8");
    expect(notes).toContain("**Dry run.**");
    expect(notes).toContain("- something changed");
    expect(notes).toContain("SmartScreen");
    expect(notes).toMatch(/macOS \(Apple Silicon\), \.dmg:\*\* its build or test failed/);
    expect(notes).toContain("## Open before this is published");
  });

  it("an image is listed by digest, only when it was pushed; required signing is about the desktop packages", async () => {
    await assembleRelease({ ...args(await stage()), dockerDigest: `sha256:${"a".repeat(64)}` });
    expect(manifest().packages.find((p) => p.id === "server-docker")).toMatchObject({
      image: `ghcr.io/loge-media/loge-server:${V}`,
      pull: `ghcr.io/loge-media/loge-server@sha256:${"a".repeat(64)}`,
      platforms: ["linux/amd64"],
    });
    await expect(assembleRelease({ ...args(await stage()), dockerDigest: "latest" })).rejects.toThrow(/digest/);
    // no desktop package, an unsigned image: nothing for require-signed to refuse
    const empty = join(work, "empty");
    mkdirSync(empty);
    await assembleRelease({
      ...args(empty),
      out: join(work, "r2"),
      succeeded: [],
      requireSigned: true,
      dockerDigest: `sha256:${"b".repeat(64)}`,
    });
    const notes = readFileSync(join(work, "r2", NOTES), "utf8");
    expect(notes).toContain("No Loge Desktop package in this release.");
    expect(notes).not.toContain("gh attestation verify");
  });

  it("a pre-release says so; attestations are mentioned only when there are any", async () => {
    const s = await stage();
    await assembleRelease({ ...args(s), attested: true });
    expect(readFileSync(join(work, "release", NOTES), "utf8")).toContain("gh attestation verify");
    expect(manifest().attested).toBe(true);
    const beta = join(work, "beta");
    mkdirSync(beta);
    await assembleRelease({ ...args(beta), out: join(work, "r3"), version: "1.0.0-beta.1", succeeded: [] });
    expect(readFileSync(join(work, "r3", NOTES), "utf8")).toContain("**Pre-release.**");
  });

  it("reasons: what each job result means, and a reason given by hand", () => {
    expect(reasons(["a=success", "b=skipped", "c=cancelled", "d=weird"], ["e=because", "b=asked so"])).toEqual({
      b: "asked so",
      c: "its job was cancelled in this run",
      d: 'its job ended with "weird"',
      e: "because",
    });
  });

  it("never deletes a folder it did not make, or the one with its input", async () => {
    const mine = join(work, "mine");
    mkdirSync(mine);
    writeFileSync(join(mine, "notes.txt"), "keep");
    await expect(assembleRelease({ ...args(await stage()), out: mine })).rejects.toThrow(/not deleting it/);
    expect(readFileSync(join(mine, "notes.txt"), "utf8")).toBe("keep");
    await expect(assembleRelease({ ...args(await stage()), out: work })).rejects.toThrow(/holds the input/);
    expect(() => replaceable(join(work, "absent"), () => false)).not.toThrow();
    expect(() => replaceable(mine, (e) => e.includes("notes.txt"))).not.toThrow();
  });

  it("verify finds a changed, an extra and a missing file", async () => {
    await assembleRelease(args(await stage()));
    const dir = join(work, "release");
    writeFileSync(join(dir, `Loge-Setup-${V}-windows-x64.exe`), pe(true));
    writeFileSync(join(dir, "extra+file.txt"), "x");
    rmSync(join(dir, `loge-${V}-source.tar.gz`));
    const m = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Manifest;
    m.packages.push({ ...(m.packages[0] as Manifest["packages"][number]) });
    const linux = m.packages[0];
    if (linux && "url" in linux) linux.url = linux.url.replace("/download/", "/elsewhere/");
    m.unavailable.push({ id: "source", label: "", reason: "" });
    writeFileSync(join(dir, MANIFEST), JSON.stringify(m));
    const bad = (await verify(dir)).join("\n");
    expect(bad).toMatch(/desktop-linux-x64 twice/);
    expect(bad).toMatch(/desktop-linux-x64's link/);
    expect(bad).toMatch(/source is both there and unavailable/);
    expect(bad).toMatch(/loge-release.json: does not match SHA256SUMS/);
    expect(bad).toMatch(/extra\+file.txt: in the release, not in loge-release.json/);
    expect(bad).toMatch(/windows-x64.exe: does not match SHA256SUMS/);
    expect(bad).toMatch(/extra\+file.txt: a character/);
    expect(bad).toMatch(/extra\+file.txt: not in SHA256SUMS/);
    expect(bad).toMatch(/source.tar.gz, which is not there/);
  });

  it("refuses a package that changed after its job, or claims another signature, or another version", async () => {
    const s = await stage();
    writeFileSync(join(s, "desktop-linux-x64", `loge-desktop_${V}_linux-x64.deb`), deb([...DEB, "x"]));
    await expect(assembleRelease(args(s))).rejects.toThrow(/SHA-256 is .*, the build said/);

    const t = await stage();
    const metaPath = join(t, "desktop-windows-x64", "meta.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    writeFileSync(metaPath, JSON.stringify({ ...meta, signing: { status: "signed", detail: "" } }));
    await expect(assembleRelease(args(t))).rejects.toThrow(/the job said signed, the file is unsigned/);

    writeFileSync(metaPath, JSON.stringify({ ...meta, version: "0.9.0" }));
    await expect(assembleRelease(args(t))).rejects.toThrow(/built as 0.9.0/);
  });

  it("sign-draft signs only a release of the tag's commit, never a dry run, and the key stays outside", async () => {
    const dir = join(work, "release");
    await assembleRelease({ ...args(await stage()), dryRun: false });
    expect(await draftProblems(dir, `v${V}`, "0123456789abcdef")).toEqual([]);
    expect(await draftProblems(dir, `v${V}`, "fedcba9876543210")).toEqual([
      `${MANIFEST} was built from 0123456789abcdef, the tag v${V} is fedcba9876543210`,
    ]);
    expect(await draftProblems(dir, "v9.9.9", "0123456789abcdef")).toEqual([`${MANIFEST} is of v${V}, not of v9.9.9`]);
    const lines = summary(JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")));
    expect(lines.join("\n")).toContain(`loge-desktop_${V}_linux-x64.deb: unsigned`);
    expect(lines.join("\n")).toMatch(/not in it: macOS/);
    writeFileSync(join(dir, "extra.bin"), "x");
    expect((await draftProblems(dir, `v${V}`, "0123456789abcdef")).join()).toMatch(/extra.bin: not in SHA256SUMS/);
    await assembleRelease({ ...args(await stage()), out: join(work, "dry") });
    expect(await draftProblems(join(work, "dry"), `v${V}`, "0123456789abcdef")).toEqual([
      `${MANIFEST} is of a dry run: its files were never meant to be published`,
    ]);
    const key = file("loge-ed25519.key", "secret");
    mkdirSync(join(work, "checkout"), { recursive: true });
    mkdirSync(join(work, "..checkout"), { recursive: true });
    expect(keyProblem(key, [join(work, "checkout"), join(work, "gone")])).toBeUndefined();
    expect(keyProblem(key, [join(work, "checkout"), work])).toMatch(/in a checkout of the repository/);
    expect(keyProblem(join(work, "none.key"), [])).toMatch(/no key file/);
    // a folder whose name starts with two dots is still inside
    const dotted = join(work, "..checkout", "k.key");
    writeFileSync(dotted, "secret");
    expect(keyProblem(dotted, [work])).toMatch(/in a checkout/);
  });

  it("sign-draft refuses to run in CI", () => {
    const r = spawnSync(process.execPath, ["scripts/release/sign-draft.ts", `v${V}`, "--key", "x"], {
      encoding: "utf8",
      env: { ...process.env, CI: "true" },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/never for CI/);
  });

  it("signed with minisign it is an update for Loge Desktop: signature, keys and readability are checked", async () => {
    const dir = join(work, "release");
    const key = testKey();
    await assembleRelease({ ...args(await stage()), dryRun: false });
    expect(signatureProblem(dir, [])).toMatch(/has no key/);
    expect(signatureProblem(dir, [key.pub])).toMatch(/is missing/);
    const bytes = readFileSync(join(dir, MANIFEST));
    writeFileSync(join(dir, SIGNATURE), minisign(bytes, key));
    expect(signatureProblem(dir, [key.pub])).toBeUndefined();
    expect(await verify(dir)).toEqual([]);
    expect(signatureProblem(dir, [testKey().pub])).toMatch(/does not know/);
    // what the updater reads is what the release says
    const r = readRelease(bytes, minisign(bytes, key), [key.pub]);
    expect(r.release).toMatchObject({ version: V, channel: "stable", changes: "- something changed" });
    expect(r.package("linux-x64")).toMatchObject({ file: `loge-desktop_${V}_linux-x64.deb` });
    expect(r.package("macos-arm64")).toBeUndefined();
    writeFileSync(join(dir, MANIFEST), bytes.toString().replace("something", "anything"));
    expect(signatureProblem(dir, [key.pub])).toMatch(/does not fit/);
    // a dry run is never one, signed or not
    await assembleRelease({ ...args(await stage()), out: join(work, "dry") });
    const dry = readFileSync(join(work, "dry", MANIFEST));
    writeFileSync(join(work, "dry", SIGNATURE), minisign(dry, key));
    expect(signatureProblem(join(work, "dry"), [key.pub])).toMatch(/dry run/);
  });

  it("publish.yml asks image-tags.ts signed whether a published release is signed for updates, with the keys in update.json", async () => {
    const dir = join(work, "release");
    const signed = (tag = `v${V}`) =>
      spawnSync(process.execPath, ["scripts/release/image-tags.ts", "signed", "--tag", tag, "--dir", dir], {
        encoding: "utf8",
      });
    // what gh release download leaves when the release has none of the two files
    mkdirSync(dir, { recursive: true });
    expect(signed()).toMatchObject({
      status: NOT_SIGNED,
      stderr: expect.stringMatching(/loge-release.json is missing/),
    });
    await assembleRelease({ ...args(await stage()), dryRun: false });
    expect(signed()).toMatchObject({ status: NOT_SIGNED, stderr: expect.stringMatching(/is missing/) });
    // a key that is not in update.json is no signature either
    writeFileSync(join(dir, SIGNATURE), minisign(readFileSync(join(dir, MANIFEST)), testKey()));
    expect(signed()).toMatchObject({ status: NOT_SIGNED, stderr: expect.stringMatching(/does not know/) });
    expect(signed("v9.9.9").status).toBe(NOT_SIGNED);
    // a check that fails itself is another answer: publish.yml leaves the release as it is then
    expect(signed("").status).toBe(1);
  });

  it("a manifest signed for another release is no signature of this one", async () => {
    const dir = join(work, "release");
    const key = testKey();
    expect(unsignedFor(`v${V}`, dir, [key.pub])).toMatch(/loge-release.json is missing/);
    await assembleRelease({ ...args(await stage()), dryRun: false });
    expect(unsignedFor(`v${V}`, dir, [key.pub])).toMatch(/is missing/);
    writeFileSync(join(dir, SIGNATURE), minisign(readFileSync(join(dir, MANIFEST)), key));
    expect(unsignedFor(`v${V}`, dir, [key.pub])).toBeUndefined();
    expect(unsignedFor("v9.9.9", dir, [key.pub])).toBe(`${MANIFEST} is of v${V}, not of v9.9.9`);
    expect(unsignedFor(`v${V}`, dir, [testKey().pub])).toMatch(/does not know/);
  });

  it("with two keys in update.json a release signed with either is signed for updates, with a third it is not", async () => {
    const dir = join(work, "release");
    const [first, second] = [testKey(), testKey()];
    const both = [first.pub, second.pub];
    await assembleRelease({ ...args(await stage()), dryRun: false });
    const bytes = readFileSync(join(dir, MANIFEST));
    for (const by of [first, second]) {
      writeFileSync(join(dir, SIGNATURE), minisign(bytes, by));
      // release.ts signature and sign-draft.ts ask signatureProblem; publish.yml (image-tags.ts) asks unsignedFor
      expect(signatureProblem(dir, both)).toBeUndefined();
      expect(unsignedFor(`v${V}`, dir, both)).toBeUndefined();
    }
    writeFileSync(join(dir, SIGNATURE), minisign(bytes, testKey()));
    expect(signatureProblem(dir, both)).toMatch(/does not know/);
    expect(unsignedFor(`v${V}`, dir, both)).toMatch(/does not know/);
    writeFileSync(join(dir, SIGNATURE), minisign(bytes, { ...first, id: testKey().id }));
    expect(signatureProblem(dir, both)).toMatch(/does not know/);
  });

  it("the keys in update.json parse, each with its own key ID, and its addresses are https", () => {
    const s = JSON.parse(readFileSync("scripts/desktop/update.json", "utf8")) as Source;
    for (const k of s.keys) expect(publicKey(k).id).toMatch(/^[0-9A-F]{16}$/);
    // the key releases are signed with, and a reserve that is kept apart from it (docs/release.md)
    expect(s.keys.length).toBeGreaterThanOrEqual(2);
    expect(new Set(s.keys.map((k) => publicKey(k).id)).size).toBe(s.keys.length);
    for (const u of [s.releases, s.list]) expect(new URL(u).protocol).toBe("https:");
  });

  it("a job that succeeded must have left its package; unsigned fails when signing is required", async () => {
    const s = await stage();
    await expect(assembleRelease({ ...args(s), succeeded: ["macos-arm64"] })).rejects.toThrow(/macos-arm64/);
    await expect(assembleRelease({ ...args(s), requireSigned: true })).rejects.toThrow(
      /not signed: desktop-linux-x64 \(unsigned\), desktop-windows-x64 \(unsigned\)/,
    );
  });

  it("a release that needs every desktop package refuses one without the Mac, and says why", async () => {
    await expect(assembleRelease({ ...args(await stage()), requireAll: true })).rejects.toThrow(
      /needs every desktop package; missing: macos-arm64 \(its build or test failed/,
    );
  });

  it("the Mac's signature comes from codesign or is stated, never assumed", async () => {
    const common = { version: V, gelato: "bundled", smoke: "not run", builtOn: "test" } as const;
    const out = join(work, "mac");
    const dmg = file("built.dmg", "koly");
    await expect(describePackage({ ...common, target: "macos-arm64", pkg: dmg, out })).rejects.toThrow(/--signing/);
    const meta = await describePackage({ ...common, target: "macos-arm64", pkg: dmg, out, signing: "ad-hoc" });
    expect(meta).toMatchObject({ file: `Loge-${V}-macos-arm64.dmg`, signing: { status: "ad-hoc" } });
    // like codesign: who signed is only said from the second "v" on
    const bin = join(work, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "codesign"),
      `#!/bin/sh
echo "TeamIdentifier=ABCDE12345" >&2
case $1 in -dvv*) echo "Authority=Developer ID Application: Someone (ABCDE12345)" >&2 ;; esac
`,
      { mode: 0o755 },
    );
    // Apple's ticket: stapled when the test says so
    writeFileSync(join(bin, "xcrun"), `#!/bin/sh\n[ "$1 $2" = "stapler validate" ] && [ -n "$STAPLED" ]\n`, {
      mode: 0o755,
    });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      const signed = () =>
        describePackage({ ...common, target: "macos-arm64", pkg: dmg, out, app: "Loge.app", signing: "signed" });
      expect(await signed()).toMatchObject({
        signing: { status: "signed", detail: "Developer ID Application (ABCDE12345), not notarised" },
      });
      vi.stubEnv("STAPLED", "1");
      expect(await signed()).toMatchObject({
        signing: { status: "signed", detail: "Developer ID Application (ABCDE12345), notarised (ticket stapled)" },
      });
    } finally {
      vi.unstubAllEnvs();
    }
    // a claim the file contradicts
    await expect(
      describePackage({ ...common, target: "windows-x64", pkg: file("w.exe", pe(false)), out, signing: "signed" }),
    ).rejects.toThrow(/--signing signed, but the package is unsigned/);
  });
});

describe("workflows", () => {
  type Step = {
    uses?: string;
    run?: string;
    if?: string;
    env?: Record<string, string>;
    with?: Record<string, unknown>;
  };
  type Job = { needs?: string | string[]; if?: string; steps?: Step[] };
  const release = parse(readFileSync(".github/workflows/release.yml", "utf8")) as { jobs: Record<string, Job> };
  const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as {
    on: Record<string, unknown>;
    jobs: Record<string, Job & { env?: Record<string, string> }>;
  };
  const text = (j: Job) => JSON.stringify(j);

  it("every desktop target is built, tested, described and handed to assemble", () => {
    const assemble = release.jobs.assemble as Job;
    for (const t of TARGETS) {
      const uploads = Object.values(release.jobs).filter((j) => text(j).includes(`"name":"desktop-${t}"`));
      // the Mac: ad hoc from its build job, or signed from macos-sign, never both in one run
      expect(uploads, t).toHaveLength(t === "macos-arm64" ? 2 : 1);
      for (const job of uploads) {
        expect(text(job)).toContain(`describe --target ${t}`);
        expect(text(job)).toMatch(/smoke/);
        expect(text(job)).toContain("--smoke passed");
      }
      expect(text(assemble)).toContain(`--job \\"${t}=`);
    }
  });

  type FullJob = Job & {
    permissions?: Record<string, string>;
    environment?: string;
    env?: Record<string, string>;
    uses?: string;
  };
  const raw = (f: string) => readFileSync(`.github/workflows/${f}`, "utf8");
  const workflows = { "release.yml": raw("release.yml"), "ci.yml": raw("ci.yml"), "publish.yml": raw("publish.yml") };

  it("every job says which rights it has, and nothing has more by default", () => {
    for (const [f, body] of Object.entries(workflows)) {
      const w = parse(body) as { permissions?: unknown; jobs: Record<string, FullJob> };
      expect(w.permissions, f).toEqual({});
      for (const [n, j] of Object.entries(w.jobs)) {
        expect(j.permissions, `${f} ${n}`).toBeDefined();
        const writes = Object.entries(j.permissions ?? {})
          .filter(([, v]) => v === "write")
          .map(([k]) => k);
        const allowed: Record<string, string[]> = {
          "release.yml ci": ["packages"],
          "ci.yml image": ["packages"],
          "ci.yml latest": ["packages"],
          "publish.yml signed": ["contents"],
          "publish.yml image": ["packages"],
          "release.yml draft": ["contents", "id-token", "attestations"],
          "release.yml cleanup": ["actions"],
        };
        expect(writes, `${f} ${n}`).toEqual(allowed[`${f} ${n}`] ?? []);
      }
    }
  });

  it("third-party code is pinned to a commit, and checkouts keep no token", () => {
    for (const [f, body] of Object.entries(workflows)) {
      const uses = [...body.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1] as string);
      for (const u of uses.filter((u) => !u.startsWith("./"))) expect(u, `${f}: ${u}`).toMatch(/@[0-9a-f]{40}$/);
      const checkouts = body.split("actions/checkout@").length - 1;
      expect(body.match(/persist-credentials: false/g)?.length, f).toBe(checkouts);
    }
  });

  it("only macos-sign sees secrets, from the environment release, and forgets them whatever happens", () => {
    for (const [f, body] of Object.entries(workflows)) {
      const w = parse(body) as { jobs: Record<string, FullJob> };
      for (const [n, j] of Object.entries(w.jobs)) {
        const t = JSON.stringify(j);
        if (f === "release.yml" && n === "macos-sign") continue;
        // GITHUB_TOKEN only
        expect(t.match(/secrets\.[A-Z_]+/g) ?? [], `${f} ${n}`).toEqual(
          (t.match(/secrets\.GITHUB_TOKEN/g) ?? []) as string[],
        );
      }
    }
    const sign = release.jobs["macos-sign"] as FullJob;
    expect(sign.environment).toBe("release");
    expect(Object.keys(sign.permissions ?? {})).toEqual(["contents"]);
    const last = (sign.steps ?? []).find((s) => s.run?.includes("delete-keychain"));
    expect(last?.if).toBe("always()");
    expect(last?.run).toContain("notary.p8");
    // the holder's name is masked before codesign or spctl can print it
    const keychain = (sign.steps ?? []).find((s) => s.run?.includes("create-keychain"))?.run ?? "";
    expect(keychain.indexOf("::add-mask::$name")).toBeGreaterThan(0);
    expect(keychain.indexOf("::add-mask::$name")).toBeLessThan(keychain.indexOf('echo "signing as team'));
    expect(keychain).toMatch(/security import .*>\/dev\/null 2>&1/);
    expect(text(sign)).toContain("notary.json");
    // the keychain list to put back is saved before anything can fail
    expect(keychain.indexOf("OLD_KEYCHAINS=")).toBeLessThan(keychain.indexOf("security create-keychain"));
    // the notary key exists only inside the step that uses it
    expect(keychain).not.toContain("APPLE_API_KEY_P8");
    const notary = (sign.steps ?? []).find((s) => s.run?.includes("notarize-macos.sh"));
    expect(notary?.env?.P8).toContain("secrets.APPLE_API_KEY_P8");
    expect(notary?.run?.indexOf('rm -f "$key"')).toBeGreaterThan(notary?.run?.indexOf("notarize-macos.sh") ?? 0);
    // no credential is left when the app and node_modules run: smoke test and describe come after the cleanup
    const names = (sign.steps ?? []).map((s) => s.run ?? "");
    const forget = names.findIndex((r) => r.includes("delete-keychain"));
    expect(forget).toBeGreaterThan(names.findIndex((r) => r.includes("notarize-macos.sh")));
    expect(forget).toBeLessThan(names.findIndex((r) => r.includes("desktop:smoke")));
    expect(forget).toBeLessThan(names.findIndex((r) => r.includes("describe --target")));
    // signs what macos-arm64 built and tested, and only then
    expect(sign.needs).toEqual(["version", "macos-arm64"]);
    expect(sign.if).toContain("needs.version.outputs.sign == 'true'");
    expect(sign.if).toContain("needs.macos-arm64.result == 'success'");
  });

  it("an upload survives a re-run of the same run, and lasts long enough for a slow approval", () => {
    for (const [n, j] of Object.entries(release.jobs as Record<string, FullJob>))
      for (const s of (j.steps ?? []).filter((s) => s.uses?.startsWith("actions/upload-artifact"))) {
        expect(s.with?.overwrite, n).toBe(true);
        expect(s.with?.["retention-days"], n).toBeLessThanOrEqual(7);
      }
  });

  it("notarize-macos.sh refuses half an API key or a missing disk image before it does anything", () => {
    for (const args of [
      ["--key", "k.p8"],
      ["--key", "k.p8", "--key-id", "1", "--issuer", "2"],
      ["a.dmg"],
      ["--bogus"],
    ]) {
      const r = spawnSync("bash", ["scripts/desktop/notarize-macos.sh", ...args], { encoding: "utf8" });
      expect(r.status, args.join(" ")).toBe(1);
      expect(r.stderr, args.join(" ")).toMatch(/^not notarised: (usage|unknown option)/);
    }
  });

  it("the release path restores no cache, so nothing a pull request cached reaches a release", () => {
    for (const [n, j] of Object.entries(release.jobs as Record<string, FullJob>))
      for (const s of j.steps ?? []) {
        expect(s.with?.cache, `${n} ${s.uses}`).toBeUndefined();
        expect(s.uses ?? "", n).not.toMatch(/actions\/cache/);
      }
    const image = ci.jobs.image as FullJob;
    const build = (image.steps ?? []).find((s) => s.uses?.startsWith("docker/build-push-action"));
    expect(String(build?.with?.["no-cache"])).toContain("inputs.publish == true");
    expect(String(build?.with?.["cache-from"])).toContain("inputs.publish != true");
  });

  it("a tag needs every desktop package unless a repository variable allows less", () => {
    const run = text(release.jobs.assemble as Job);
    expect(run).toContain("--require-all");
    expect(run).toContain("vars.LOGE_RELEASE_ALLOW_PARTIAL");
  });

  it("cleanup deletes every package artifact of the run, whatever happened, and checks", () => {
    const c = release.jobs.cleanup as FullJob;
    expect(c.if).toBe("always()");
    expect(c.permissions).toEqual({ actions: "write" });
    const run = c.steps?.[0]?.run ?? "";
    expect(run).toContain("-X DELETE");
    expect(run).toContain('startswith("described-")');
    expect(run).toContain("still there");
    // it waits for every job that uploads
    const uploaders = Object.entries(release.jobs).filter(([, j]) => text(j).includes("upload-artifact"));
    const waits = (n: string, seen = new Set<string>()): Set<string> => {
      for (const d of [(release.jobs[n] as Job).needs ?? []].flat()) if (!seen.has(d)) waits(d, seen.add(d));
      return seen;
    };
    for (const [n] of uploaders) expect(waits("cleanup").has(n), n).toBe(true);
  });

  it("nothing is published without a tag and passing checks, and then only as a draft", () => {
    const draft = release.jobs.draft as Job;
    expect(draft.if).toContain("needs.version.outputs.publish == 'true'");
    expect(draft.if).toContain("needs.ci.result == 'success'");
    expect(text(draft)).toContain("--draft");
    const others = Object.entries(release.jobs).filter(([n]) => n !== "draft");
    for (const [n, j] of others) expect(text(j), n).not.toMatch(/gh release (create|upload|edit)/);
    expect(text(release.jobs.assemble as Job)).toContain("--dry-run");
  });

  it("a release carries the copyleft programs' sources: fetched in their own job, required for a tag", () => {
    const sources = release.jobs.sources as Job;
    expect(text(sources)).toContain("scripts/release/sources.ts fetch");
    expect(text(sources)).toContain("needs.version.outputs.platforms");
    expect(text(sources)).toContain("$WITHOUT_GELATO");
    expect(text(sources)).not.toMatch(/secrets\./);
    const assemble = release.jobs.assemble as Job & { needs: string[] };
    expect(assemble.needs).toContain("sources");
    expect(text(assemble)).toContain('--sources \\"$RUNNER_TEMP/sources\\"');
    expect(text(assemble)).toMatch(/PUBLISH\\" = true \]; then echo \\"::error::the sources job/);
  });

  it("an X.Y.Z tag of the image comes only from publish.yml, after Publish, and :latest moves one at a time", () => {
    const publish = parse(raw("publish.yml")) as {
      on: Record<string, { types?: string[] }>;
      concurrency?: unknown;
      jobs: Record<string, FullJob & { concurrency?: { group: string; "cancel-in-progress": boolean } }>;
    };
    expect(Object.keys(publish.on).sort()).toEqual(["release", "workflow_dispatch"]);
    expect(publish.on.release?.types).toEqual(["published"]);
    const steps = JSON.stringify(publish.jobs.image);
    expect(steps).toContain("image-tags.ts publish");
    expect(steps).toContain("imagetools create");
    expect(steps).not.toMatch(/build-push-action|docker build /);
    // the same group as master's latest job, which moves :latest until the first release; the build itself is not in it
    const latest = ci.jobs.latest as FullJob & { concurrency?: { group: string }; needs?: string; if?: string };
    expect(publish.concurrency).toBeUndefined();
    expect(publish.jobs.image?.concurrency?.group).toBe("ghcr-tags");
    expect(publish.jobs.image?.concurrency?.["cancel-in-progress"]).toBe(false);
    expect(latest.concurrency?.group).toBe("ghcr-tags");
    expect(latest.needs).toBe("image");
    expect(latest.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/master'");
    expect(JSON.stringify(latest.steps)).toContain("image-tags.ts latest");
    // not this run's image: an older run may end after a newer one
    expect(JSON.stringify(latest)).not.toContain("needs.image.outputs");
    expect((ci.jobs.image as { concurrency?: unknown }).concurrency).toBeUndefined();
    expect(JSON.stringify(ci.jobs.image?.steps)).toContain("image-tags.ts ci");
    // the tag reaches the shell through env only
    expect(raw("publish.yml")).not.toMatch(/run:[^\n]*\$\{\{/);
    expect(JSON.stringify(publish.jobs.image)).not.toMatch(/run[^,]*\$\{\{[^}]*(tag|inputs)/);
    // no workflow names an X.Y.Z or :latest tag of its own
    for (const f of ["ci.yml", "release.yml", "publish.yml"])
      expect(raw(f), f).not.toMatch(/loge-server:(latest|\$v|\$\{)/);
  });

  it("a release published without its update signature is a draft again before any image tag moves", () => {
    const publish = parse(raw("publish.yml")) as {
      jobs: Record<string, FullJob & { needs?: string; if?: string; concurrency?: unknown }>;
    };
    const signed = publish.jobs.signed;
    expect(signed?.if).toBe("github.event_name == 'release'");
    const run = JSON.stringify(signed?.steps);
    expect(run).toContain("image-tags.ts signed");
    expect(run).toContain("--draft=true");
    expect(run).toContain('signed --tag \\"$TAG\\"');
    expect(run).toContain("exit 1");
    // a download that failed proves nothing: it fails the step, and the release stays as it is; so does a failed check
    expect(run).not.toContain("|| true;");
    expect(run).toContain(`[ \\"$rc\\" != ${NOT_SIGNED} ]`);
    // the check never waits in the queue of ghcr-tags, where GitHub may replace a waiting job
    expect(signed?.concurrency).toBeUndefined();
    expect(publish.jobs.image?.needs).toBe("signed");
    // by hand (workflow_dispatch) the job above is skipped, and image still runs; never after it failed
    expect(publish.jobs.image?.if).toContain("needs.signed.result == 'success'");
    expect(publish.jobs.image?.if).toContain("needs.signed.result == 'skipped'");
    // until it is signed, the draft's title says not to publish it, and sign-draft.ts gives it its own name
    const titles = [...raw("release.yml").matchAll(/--title "([^"]+)"/g)].map((m) => m[1]);
    expect(titles).toEqual([unsignedTitle("$VERSION"), unsignedTitle("$VERSION")]);
    expect(readFileSync("scripts/release/sign-draft.ts", "utf8")).toMatch(/"--title", `Loge \$\{m\.version\}`/);
  });

  it("ci.yml pushes a release image only when release.yml says so", () => {
    expect(ci.on.workflow_call).toBeDefined();
    expect(JSON.stringify(ci.on.push)).not.toContain("tags");
    const push = ci.jobs.image?.env?.PUSH ?? "";
    expect(push).toContain("inputs.publish");
    expect(push).toContain("refs/heads/master");
  });

  it("the scripts the workflow runs exist", () => {
    for (const p of ["scripts/desktop/windows-programs.ps1", "scripts/desktop/files/windows/compile.ps1"])
      expect(() => readFileSync(p)).not.toThrow();
  });

  it("compile.ps1 stays one statement per line: over ssh, powershell -Command - runs it line by line", () => {
    const lines = readFileSync("scripts/desktop/files/windows/compile.ps1", "utf8").split(/\r?\n/);
    for (const l of lines.filter((l) => l.trim() && !l.startsWith("#")))
      expect(l, l).not.toMatch(/[{(|`,]\s*$|^\s*[})]/);
    expect(lines.join("\n")).toContain('"compiled"');
  });

  it("the draft needs a pushed tag itself, not only the version job's word", () => {
    expect((release.jobs.draft as Job).if).toContain("github.event_name == 'push'");
    for (const t of TARGETS) {
      const job = Object.values(release.jobs).find((j) => text(j).includes(`"name":"desktop-${t}"`));
      const first = Object.entries(release.jobs).find(([, j]) => j.if?.includes(`',${t},'`));
      expect(first?.[1].if, t).toContain("needs.version.outputs.platforms");
      expect(job).toBeDefined();
    }
  });
});

describe("image tags", () => {
  const sha = "a".repeat(40);
  const IMG = "ghcr.io/loge-media/loge-server";

  const base = { sha, pinned: "0.3.0" };

  it("master: :latest only until the first release has its own image", () => {
    expect(masterIsLatest(undefined, undefined)).toBe(true);
    // published, but its publish.yml failed: :latest stays with master instead of standing still
    expect(masterIsLatest("v0.3.0", undefined)).toBe(true);
    expect(masterIsLatest("v0.3.0", `sha256:${"c".repeat(64)}`)).toBe(false);
    expect(() => masterIsLatest("nightly", undefined)).toThrow(/latest release is nightly/);
  });

  it("master's tags go to its newest commit with an image, whichever run ends last", () => {
    // master as GitHub lists it: merges m1 to m4, with the commits of their branches in between
    const commit = (sha: string, ...parents: string[]): Commit => ({ sha, parents: parents.map((p) => ({ sha: p })) });
    const master = [
      commit("m4", "m3", "b4"),
      commit("b4", "m1"),
      commit("m3", "m2", "b3"),
      commit("m2", "m1", "b2"),
      commit("b3", "m1"),
      commit("b2", "m1"),
      commit("m1", "m0"),
    ];
    const images: Record<string, string> = { m1: "d1", m2: "d2" };
    const asked: string[] = [];
    const imageOf = (s: string) => {
      asked.push(s);
      return images[s];
    };
    // m4's and m3's images are not there yet
    expect(newestImage(master, imageOf)).toEqual({ sha: "m2", digest: "d2" });
    expect(asked).toEqual(["m4", "m3", "m2"]); // the branches' own commits are not master's
    // m3's run ends, then the slower one of m2: both set m3
    images.m3 = "d3";
    expect(newestImage(master, imageOf)).toEqual({ sha: "m3", digest: "d3" });
    // a registry error is no missing image
    expect(() =>
      newestImage(master, () => {
        throw new Error("toomanyrequests");
      }),
    ).toThrow(/toomanyrequests/);
    expect(() => newestImage(master, () => undefined)).toThrow(/none of master's last 7 commits/);
  });

  it("an image's digest: absent only when the registry says so", () => {
    const run = (status: number, stdout: string, stderr = "") =>
      (() => ({ status, stdout, stderr })) as unknown as typeof import("node:child_process").spawnSync;
    const d = `sha256:${"d".repeat(64)}`;
    expect(digestOf(`${IMG}:0.3.0`, run(0, JSON.stringify({ digest: d })))).toBe(d);
    expect(digestOf(`${IMG}:0.3.0`, run(1, "", `ERROR: ${IMG}:0.3.0: not found\n`))).toBeUndefined();
    expect(() => digestOf(`${IMG}:0.3.0`, run(1, "", "ERROR: failed to authorize: 403 Forbidden"))).toThrow(/403/);
    expect(() => digestOf(`${IMG}:0.3.0`, run(1, "", "ERROR: toomanyrequests"))).toThrow(/toomanyrequests/);
    expect(() => digestOf(`${IMG}:0.3.0`, run(0, "{}"))).toThrow(/no digest/);
  });

  it("versions compare by number", () => {
    expect(newer("0.10.0", "0.4.1")).toBe(true);
    expect(newer("0.4.1", "0.10.0")).toBe(false);
    expect(newer("1.0.0", "1.0.0")).toBe(false);
    expect(newer("1.0.1", "1.0.0")).toBe(true);
  });

  it("a build: the commit only, nothing an installed Loge would offer", () => {
    expect(ciTags({ ...base, ref: "refs/tags/v0.3.0" })).toEqual([`${IMG}:${sha}`]);
    expect(() => ciTags({ ...base, ref: "refs/tags/v0.3.1" })).toThrow(/versions.json says 0.3.0/);
    // :edge and :latest follow in ci.yml's latest job
    expect(ciTags({ ...base, ref: "refs/heads/master" })).toEqual([`${IMG}:${sha}`]);
    // a pull request or a dry run builds under the commit and pushes nothing (ci.yml's PUSH)
    expect(ciTags({ ...base, ref: "refs/pull/1/merge" })).toEqual([`${IMG}:${sha}`]);
    expect(() => ciTags({ ...base, ref: "refs/heads/master", sha: "nope" })).toThrow(/not a commit/);
  });

  const digest = `sha256:${"b".repeat(64)}`;
  const manifest = (version: string, over: Partial<Manifest> = {}) =>
    ({
      tag: `v${version}`,
      version,
      dryRun: false,
      packages: [{ id: "server-docker", digest, pull: `${IMG}@${digest}` }],
      ...over,
    }) as unknown as Manifest;
  const ok = { signature: undefined, published: [] as string[] };

  it("Publish: :X.Y.Z by digest, and :latest for the newest stable release only", () => {
    expect(publishTags({ ...ok, tag: "v0.3.0", manifest: manifest("0.3.0") })).toEqual({
      digest,
      tags: [`${IMG}:0.3.0`, `${IMG}:latest`],
    });
    // a fix of an older line after a newer release: its own tag, :latest stays
    expect(publishTags({ ...ok, tag: "v0.3.1", manifest: manifest("0.3.1"), published: ["0.4.0"] }).tags).toEqual([
      `${IMG}:0.3.1`,
    ]);
    expect(
      publishTags({ ...ok, tag: "v0.4.1", manifest: manifest("0.4.1"), published: ["0.4.0", "0.10.0"] }).tags,
    ).toEqual([`${IMG}:0.4.1`]);
    expect(publishTags({ ...ok, tag: "v0.11.0", manifest: manifest("0.11.0"), published: ["0.10.0"] }).tags).toContain(
      `${IMG}:latest`,
    );
    // a pre-release: its own tag, which no installed Loge offers
    expect(publishTags({ ...ok, tag: "v1.0.0-beta.1", manifest: manifest("1.0.0-beta.1") }).tags).toEqual([
      `${IMG}:1.0.0-beta.1`,
    ]);
    // published again by hand: the same digest is fine
    expect(publishTags({ ...ok, tag: "v0.3.0", manifest: manifest("0.3.0"), existing: digest }).digest).toBe(digest);
  });

  it("Publish refuses what must not reach a server", () => {
    const m = manifest("0.3.0");
    expect(() =>
      publishTags({ ...ok, tag: "v0.3.0", manifest: m, signature: "loge-release.json.minisig is missing" }),
    ).toThrow(/not signed for updates/);
    expect(() => publishTags({ ...ok, tag: "v0.3.0", manifest: manifest("0.3.0", { dryRun: true }) })).toThrow(
      /dry run/,
    );
    expect(() => publishTags({ ...ok, tag: "v0.3.1", manifest: m })).toThrow(/not of v0.3.1/);
    expect(() => publishTags({ ...ok, tag: "v0.3.0", manifest: manifest("0.3.0", { packages: [] }) })).toThrow(
      /no server image/,
    );
    expect(() => publishTags({ ...ok, tag: "v0.3.0", manifest: m, existing: `sha256:${"c".repeat(64)}` })).toThrow(
      /never changes/,
    );
    // the source archives are required on this path too
    expect(() =>
      publishTags({ ...ok, tag: "v0.3.0", manifest: manifest("0.3.0", { blockers: [NO_SOURCES] }) }),
    ).toThrow(/still lists what is open/);
    const desktop = { id: "linux-x64", edition: "desktop", file: "x.deb" };
    const withDesktop = (sources: unknown[]) =>
      manifest("0.3.0", {
        packages: [{ id: "server-docker", digest, pull: `${IMG}@${digest}` }, desktop],
        sources,
      } as unknown as Partial<Manifest>);
    expect(() => publishTags({ ...ok, tag: "v0.3.0", manifest: withDesktop([]) })).toThrow(/without their sources/);
    expect(publishTags({ ...ok, tag: "v0.3.0", manifest: withDesktop([{ file: "source-x-1.tar" }]) }).digest).toBe(
      digest,
    );
  });
});
