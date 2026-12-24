// The release: version rules, what a package's signature is read as, the manifest and checksums, and that the workflow
// keeps to the scripts. Synthetic packages only; the real builds are in .github/workflows/release.yml.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { buildName, releaseName, TARGETS } from "../scripts/desktop/names.ts";
import {
  codesignStatus,
  debSignature,
  MANIFEST,
  type Manifest,
  NOT_BUILT,
  NOTES,
  peSignature,
  SIGNATURE,
  SUMS,
  signatureProblem,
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

  it("the keys in update.json parse, and its addresses are https", () => {
    const s = JSON.parse(readFileSync("scripts/desktop/update.json", "utf8")) as Source;
    for (const k of s.keys) expect(publicKey(k).id).toMatch(/^[0-9A-F]{16}$/);
    for (const u of [s.releases, s.list]) expect(new URL(u).protocol).toBe("https:");
  });

  it("a job that succeeded must have left its package; unsigned fails when signing is required", async () => {
    const s = await stage();
    await expect(assembleRelease({ ...args(s), succeeded: ["macos-arm64"] })).rejects.toThrow(/macos-arm64/);
    await expect(assembleRelease({ ...args(s), requireSigned: true })).rejects.toThrow(
      /not signed: desktop-linux-x64 \(unsigned\), desktop-windows-x64 \(unsigned\)/,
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
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      expect(
        await describePackage({ ...common, target: "macos-arm64", pkg: dmg, out, app: "Loge.app", signing: "signed" }),
      ).toMatchObject({ signing: { status: "signed", detail: "Developer ID Application (ABCDE12345)" } });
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
  type Job = { needs?: string | string[]; if?: string; steps?: { run?: string; with?: Record<string, string> }[] };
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
      expect(uploads, t).toHaveLength(1);
      const job = uploads[0] as Job;
      expect(text(job)).toContain(`describe --target ${t}`);
      expect(text(job)).toMatch(/smoke/);
      expect(text(job)).toContain("--smoke passed");
      expect(text(assemble)).toContain(`--job \\"${t}=`);
    }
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
