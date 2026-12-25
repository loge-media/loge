// The sources and notices of what Loge Desktop ships (docs/release.md, "Sources"): that every copyleft program and
// package has its source pinned, that the NuGet notice is of the pinned Jellyfin, and that a drift goes red. Offline:
// the pins are checked as they are committed; fetching them is the release's job (scripts/release/sources.ts).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  archiveName,
  COPYLEFT,
  type Components,
  fetchSource,
  groups,
  type NoticeFile,
  type NpmSources,
  noticeDrift,
  noticeMarkdown,
  npmProblems,
  nugetOf,
  problems,
  retry,
} from "../scripts/release/sources.ts";

const read = <T>(f: string) => JSON.parse(readFileSync(join("scripts/desktop", f), "utf8")) as T;
const components = read<Components>("components.json");
const npm = read<NpmSources>("npm-sources.json");
const jellyfin = components["linux-x64"]?.jellyfin?.version ?? "";
const notice = read<NoticeFile>(`notices/jellyfin-${jellyfin}.json`);
const clone = <T>(x: T): T => structuredClone(x);

let work: string;
beforeEach(() => {
  retry.wait = 0;
  work = mkdtempSync(join(tmpdir(), "loge-sources-test-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

describe("the pins", () => {
  it("every copyleft component and Jellyfin package has its source, and nothing is unknown", () => {
    expect(problems(components, npm, [notice])).toEqual([]);
  });

  it("are of the versions that ship", () => {
    for (const [t, comps] of Object.entries(components)) {
      const ffmpeg = comps.ffmpeg;
      expect(ffmpeg?.sources?.[0], t).toMatchObject({
        name: "jellyfin-ffmpeg",
        url: `https://github.com/jellyfin/jellyfin-ffmpeg/archive/refs/tags/v${ffmpeg?.version}.tar.gz`,
      });
      const j = comps.jellyfin?.sources ?? [];
      for (const repo of ["jellyfin", "jellyfin-web"])
        expect(
          j.some(
            (s) => "url" in s && s.url === `https://github.com/jellyfin/${repo}/archive/refs/tags/v${jellyfin}.tar.gz`,
          ),
          `${t} ${repo}`,
        ).toBe(true);
      expect(comps.jellyfin?.version).toBe(notice.jellyfin);
      // the notice was made of each target's own Jellyfin
      expect(notice.targets[t]?.length, t).toBeGreaterThan(50);
    }
  });

  it("go red for a copyleft component without its source, or a package of a licence nobody read", () => {
    const c = clone(components);
    const linux = c["linux-x64"] as Components[string];
    delete linux.gelato?.sources;
    (linux.node as Components[string][string]).license = "GPL-2.0";
    const n = clone(notice);
    const someone = Object.keys(n.packages)[0] ?? "";
    (n.packages[someone] as NoticeFile["packages"][string]).license = "SSPL-1.0";
    const lgpl = Object.entries(n.packages).find(([, p]) => /LGPL/.test(p.license))?.[0] ?? "";
    for (const t of Object.values(c))
      if (t.jellyfin) t.jellyfin.sources = t.jellyfin.sources?.filter((s) => !("package" in s && s.package === lgpl));
    const out = problems(c, npm, [n]).join("\n");
    expect(out).toContain("linux-x64 gelato: GPL-3.0, but no sources");
    expect(out).toContain("linux-x64 node: GPL-2.0, but no sources");
    expect(out).toContain(`${someone}: SSPL-1.0 is not a licence Loge knows`);
    expect(out).toContain(`${lgpl} is`);
    // a pin that is not one
    const d = clone(components);
    d["linux-x64"]?.ffmpeg?.sources?.push({ name: "x", git: "https://example.invalid/x.git", commit: "main" });
    expect(problems(d, npm, [notice]).join("\n")).toContain("main is not a commit");
    // AIOStreams' source is what Loge builds it from
    const e = clone(components);
    const aio = e["linux-x64"]?.aiostreams?.sources?.[0];
    if (aio && "url" in aio) aio.sha256 = "0".repeat(64);
    expect(problems(e, npm, [notice]).join("\n")).toContain("not the tarball it is built from");
  });

  it("one archive per component and version, each source once, Gelato only when it ships", () => {
    const all = groups(components, npm, Object.keys(components));
    const names = all.map((g) => g.component);
    expect(names).toEqual([...new Set(names)]);
    expect(names).toContain("gelato");
    expect(groups(components, npm, Object.keys(components), false).map((g) => g.component)).not.toContain("gelato");
    const ffmpeg = all.find((g) => g.component === "ffmpeg");
    // the tag's own archive is in every platform's build
    expect(ffmpeg?.sources[0]?.targets).toEqual(Object.keys(components));
    for (const g of all) expect(COPYLEFT.test(g.license), g.component).toBe(true);
    expect(archiveName("ffmpeg", "8.1.3-2")).toBe("source-ffmpeg-8.1.3-2.tar");
  });
});

describe("Jellyfin's NuGet notice", () => {
  const deps = (keys: string[]) =>
    JSON.stringify({
      libraries: {
        "Jellyfin.Server/12.2.0": { type: "project" },
        ...Object.fromEntries(
          keys.map((k) => [
            k.startsWith("Microsoft.NETCore.App.Runtime") ? `runtimepack.${k}` : k,
            { type: "package" },
          ]),
        ),
      },
    });

  it("matches the deps.json it was made of, and says what differs otherwise", () => {
    const keys = notice.targets["linux-x64"] ?? [];
    expect(nugetOf(deps(keys))).toEqual([...keys].sort((a, b) => a.localeCompare(b)));
    expect(noticeDrift(deps(keys), notice, "linux-x64")).toEqual([]);
    const [gone = "", ...rest] = keys;
    expect(noticeDrift(deps([...rest, "New.Package/1.0.0"]), notice, "linux-x64")).toEqual([
      "New.Package/1.0.0 is in Jellyfin, not in the notice",
      `${gone} is in the notice, not in Jellyfin`,
    ]);
    expect(noticeDrift(deps(keys), undefined, "linux-x64")[0]).toMatch(/no notice/);
  });

  it("names each package, its licence and its texts, and where the copyleft ones' source is", () => {
    const texts = Object.fromEntries(
      Object.values(notice.packages).flatMap((p) => p.files.map((f) => [f.sha256, `the text of ${f.name}`])),
    );
    const md = noticeMarkdown(
      notice,
      "linux-x64",
      (k) => (k.startsWith("TagLibSharp/") ? "source-jellyfin.tar" : undefined),
      texts,
    );
    for (const k of notice.targets["linux-x64"] ?? []) expect(md).toContain(k.replace("/", " | "));
    expect(md).toMatch(/TagLibSharp \| [\d.]+ \| LGPL-2\.1-only \(source: source-jellyfin\.tar\)/);
    expect(md).toContain("the text of LICENSE");
    // the texts are fetched by the build; one it did not fetch stops it
    expect(() => noticeMarkdown(notice, "linux-x64", () => undefined, {})).toThrow(/not fetched/);
  });
});

describe("npm packages in the app", () => {
  function installed(name: string, version: string, license: string) {
    const at = join(work, "app", "node_modules", ".pnpm", `${name.replace("/", "+")}@${version}`, "node_modules", name);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "package.json"), JSON.stringify({ name, version, license }));
  }
  it("a copyleft one without a pinned source goes red", () => {
    installed("left-pad", "1.3.0", "MIT");
    installed("lightningcss-linux-x64-gnu", "1.33.0", "MPL-2.0");
    expect(npmProblems(join(work, "app"), npm)).toEqual([]);
    installed("lightningcss-linux-x64-gnu", "1.34.0", "MPL-2.0");
    installed("@scope/thing", "2.0.0", "LGPL-3.0-or-later");
    expect(npmProblems(join(work, "app"), npm)).toEqual([
      "@scope/thing@2.0.0 is LGPL-3.0-or-later, but scripts/desktop/npm-sources.json has no source for it",
      "lightningcss-linux-x64-gnu@1.34.0 is MPL-2.0, but scripts/desktop/npm-sources.json has no source for it",
    ]);
  });
});

describe("fetching a source", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();

  it("a git checkout by its commit, without .git, the same bytes each time; a wrong commit fails", async () => {
    const repo = join(work, "repo");
    mkdirSync(join(repo, "lib"), { recursive: true });
    git(work, "init", "-q", repo);
    writeFileSync(join(repo, "lib", "a.c"), "int a;\n");
    writeFileSync(join(repo, "README"), "x\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "one");
    const commit = git(repo, "rev-parse", "HEAD");
    git(repo, "commit", "-qm", "two", "--allow-empty");
    const out = join(work, "out");
    mkdirSync(out);
    const s = { name: "lib", git: `file://${repo}`, commit };
    const file = await fetchSource(s, out, join(work, "w"));
    expect(file).toBe(`lib-${commit.slice(0, 12)}.tar.gz`);
    const list = execFileSync("tar", ["-tzf", join(out, file)], { encoding: "utf8" });
    expect(list).toContain("lib/lib/a.c");
    expect(list).not.toContain(".git");
    const first = readFileSync(join(out, file));
    await fetchSource(s, out, join(work, "w"));
    expect(readFileSync(join(out, file)).equals(first)).toBe(true);
    // only some paths of a larger repository
    const part = await fetchSource({ ...s, name: "part", paths: ["lib"] }, out, join(work, "w"));
    expect(execFileSync("tar", ["-tzf", join(out, part)], { encoding: "utf8" })).not.toContain("README");
    await expect(fetchSource({ ...s, commit: "f".repeat(40) }, out, join(work, "w"))).rejects.toThrow();
  });

  it("a tarball by its SHA-256; other bytes fail", async () => {
    const body = "a tarball";
    const server = createServer((_q, r) => r.end(body));
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x-1.0.tar.gz`;
    const sha256 = "b6d8e1bdc0b4d3c3f9c4b8e5d1a6c3f3e0b1a2c3d4e5f60718293a4b5c6d7e8f";
    const real = execFileSync("sha256sum", { input: body, encoding: "utf8" }).slice(0, 64);
    try {
      const out = join(work, "out");
      mkdirSync(out);
      expect(await fetchSource({ name: "x-1.0", url, sha256: real, size: body.length }, out, work)).toBe(
        "x-1.0.tar.gz",
      );
      await expect(fetchSource({ name: "x-1.0", url, sha256, size: 1 }, out, work)).rejects.toThrow(/pinned/);
    } finally {
      server.close();
    }
  });
});
