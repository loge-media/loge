// The licences of what Loge passes on: the web bundles, the server image and Loge Desktop. The builds write the lists from
// what is really inside and stop when a text is missing; here is that they do stop, and that the pinned lists are whole.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type LibraryNotices,
  leadingComment,
  libraryMarkdown,
  libraryProblems,
  sourceKey,
  textsFor,
} from "../scripts/desktop/library-notices.ts";
import { licenceProblems, TEXT_OF } from "../scripts/desktop/licences.ts";
import { debianMarkdown, imageProblems, npmSourceRows, parseDpkg, readme } from "../scripts/licences/image.ts";
import {
  copyleftOf,
  installedIn,
  type Notice,
  namesIn,
  noticeProblems,
  noticeText,
  packageDir,
  readPackage,
} from "../scripts/licences/notices.ts";
import { bundlerOf, importedPackages, licences } from "../scripts/licences/vite.ts";
import type { Components, NpmSources } from "../scripts/release/sources.ts";

const MIT = "Copyright (c) someone\n\nPermission is hereby granted, free of charge, to any person";
const read = <T>(f: string) => JSON.parse(readFileSync(join("scripts/desktop", f), "utf8")) as T;
const components = read<Components>("components.json");
const pins = read<NpmSources>("npm-sources.json");
const libraries = read<LibraryNotices>(`notices/ffmpeg-${components["linux-x64"]?.ffmpeg?.version}.json`);

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "loge-licences-test-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function put(path: string, text: string) {
  const at = join(work, path);
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, text);
}
function pkg(at: string, name: string, version: string, license: string, files: Record<string, string>) {
  put(`${at}/node_modules/${name}/package.json`, JSON.stringify({ name, version, license, main: "index.js" }));
  for (const [f, text] of Object.entries(files)) put(`${at}/node_modules/${name}/${f}`, text);
}

describe("a package's notice", () => {
  it("is its licence files; a short Apache notice gets the licence itself", () => {
    pkg("a", "@x/y", "1.0.0", "Apache-2.0", { LICENSE: "Copyright someone. Licensed under the Apache License" });
    const [n] = readPackage(join(work, "a/node_modules/@x/y"));
    expect(n).toMatchObject({ name: "@x/y", version: "1.0.0", license: "Apache-2.0" });
    expect(n?.texts.map((t) => t.file)).toEqual(["LICENSE", "Apache-2.0.txt"]);
    expect(noticeProblems([n as Notice])).toEqual([]);
  });

  it("goes red without a text, with another one, and under a licence nobody read", () => {
    const n = (license: string, text?: string): Notice => ({
      name: "p",
      version: "1.0.0",
      license,
      project: "",
      texts: text === undefined ? [] : [{ file: "LICENSE", text }],
    });
    expect(noticeProblems([n("MIT", MIT)])).toEqual([]);
    expect(noticeProblems([n("MIT")])[0]).toMatch(/p@1\.0\.0: no licence text/);
    expect(noticeProblems([n("MIT", " \n")])[0]).toMatch(/no licence text/);
    expect(noticeProblems([n("OFL-1.1", MIT)])[0]).toMatch(/do not hold OFL-1\.1/);
    expect(noticeProblems([n("SSPL-1.0", "text")])[0]).toMatch(/not a licence Loge knows/);
    expect(copyleftOf([n("MIT", MIT), n("MPL-2.0", "text")])).toHaveLength(1);
  });

  it("names what is compiled into hls.js, at the version hls.js builds with", () => {
    const all = readPackage("node_modules/hls.js");
    expect(all.map((n) => n.name)).toEqual(["hls.js", "eventemitter3", "url-toolkit"]);
    expect(noticeProblems(all)).toEqual([]);
  });

  it("a list has each package once and each text once", () => {
    const n = (name: string): Notice => ({
      name,
      version: "1.0.0",
      license: "MIT",
      project: "https://example.org",
      texts: [{ file: "LICENSE", text: MIT }],
    });
    const text = noticeText("Title", "Intro", [n("b"), n("a"), n("a")]);
    expect([...namesIn(text)]).toEqual(["a 1.0.0", "b 1.0.0"]);
    expect(text.split("Permission is hereby")).toHaveLength(2);
  });
});

describe("a web bundle", () => {
  const bundle = async (license: Record<string, string>) => {
    pkg("app", "used", "1.2.3", "MIT", { "index.js": "export const used = () => console.log(1)", ...license });
    pkg("app", "unused", "1.0.0", "MIT", { "index.js": "export const unused = 1" });
    pkg("app", "a-font", "2.0.0", "OFL-1.1", {
      LICENSE: "SIL OPEN FONT LICENSE",
      "index.css": '@font-face { font-family: "A"; src: url(./a.woff2); }',
      "a.woff2": "not really a font",
    });
    put("app/index.html", '<script type="module" src="/main.js"></script>');
    put("app/main.js", 'import "./main.css"; import { used } from "used"; import { unused } from "unused"; used();');
    put("app/main.css", '@import "a-font/index.css";');
    const root = join(work, "app");
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [licences("Test")],
      build: { outDir: join(root, "dist"), assetsInlineLimit: 0 },
    });
    return readFileSync(join(root, "dist/licenses.txt"), "utf8");
  };

  it("lists the code and the fonts in it, not what was left out", async () => {
    const text = await bundle({ LICENSE: MIT });
    expect([...namesIn(text)]).toEqual(["a-font 2.0.0", "used 1.2.3", expect.stringMatching(/^vite \d/)]);
    expect(text).toContain("SIL OPEN FONT LICENSE");
  });

  it("does not build with a package that has no licence text", async () => {
    await expect(bundle({})).rejects.toThrow(/used@1\.2\.3: no licence text/);
  });

  it("both of Loge's have the plugin, and their style sheets' packages are found", () => {
    for (const ui of ["web", "player"]) {
      expect(readFileSync(`${ui}/vite.config.ts`, "utf8")).toMatch(/licences\("/);
      const css = importedPackages(readFileSync(`${ui}/src/styles.css`, "utf8"));
      expect(css).toEqual(["tailwindcss", "@fontsource-variable/geist", "@fontsource-variable/geist-mono"]);
      for (const name of css) expect(noticeProblems(readPackage(`node_modules/${name}`)), name).toEqual([]);
    }
    expect(packageDir("/x/node_modules/.pnpm/@a+b@1/node_modules/@a/b/dist/i.js")).toBe(
      "/x/node_modules/.pnpm/@a+b@1/node_modules/@a/b",
    );
    expect(packageDir("/x/web/src/main.tsx")).toBeUndefined();
  });
});

describe("the server image", () => {
  const debian = parseDpkg("libc6\t2.36-9\tglibc\t2.36-9\nsmbclient\t2:4.17\tsamba\t2:4.17+dfsg\n");
  function image() {
    put("app/LICENSE", readFileSync("LICENSE", "utf8"));
    put("usr/local/LICENSE", "Node.js is licensed for use as follows");
    put("usr/share/common-licenses/GPL-3", "GNU GENERAL PUBLIC LICENSE\n Version 3");
    for (const p of debian) put(`usr/share/doc/${p.name}/copyright`, "text");
    pkg("app", "left", "1.0.0", "MIT", { LICENSE: MIT });
    pkg("app", "lightningcss", "1.33.0", "MPL-2.0", { LICENSE: "Mozilla Public License" });
    const list = (names: string[]) =>
      noticeText(
        "t",
        "i",
        names.map((name) => ({
          name,
          version: "1.0.0",
          license: "MIT",
          project: "",
          texts: [{ file: "", text: "SIL OPEN FONT LICENSE" }],
        })),
      );
    for (const ui of ["web", "player"])
      put(`app/${ui}/dist/licenses.txt`, list(["react", "tailwindcss", "@fontsource-variable/geist"]));
    const packages = installedIn(join(work, "app"));
    put("app/licenses/npm-packages.txt", noticeText("t", "i", packages));
    put("app/licenses/debian-packages.md", debianMarkdown(debian));
    put("app/licenses/README.md", readme("v24", npmSourceRows(copyleftOf(packages), pins).rows));
  }
  const problems = () => imageProblems({ app: join(work, "app"), root: work, debian });

  it("has Loge's licence, every package's, and where the source of the copyleft ones is", () => {
    image();
    expect(problems()).toEqual([]);
    const table = debianMarkdown(debian);
    expect(table).toContain("https://snapshot.debian.org/package/samba/2%3A4.17%2Bdfsg/");
    expect(readFileSync(join(work, "app/licenses/README.md"), "utf8")).toMatch(
      /\| lightningcss 1\.33\.0 \| MPL-2\.0 \| https:.*lightningcss.*v1\.33\.0/,
    );
    expect(
      npmSourceRows([{ ...(copyleftOf(installedIn(join(work, "app")))[0] as Notice), version: "9" }], pins),
    ).toEqual({
      rows: [],
      missing: ["lightningcss@9: MPL-2.0, but scripts/desktop/npm-sources.json has no source for it"],
    });
  });

  it.each([
    ["app/LICENSE", /LICENSE is missing/],
    ["usr/local/LICENSE", /usr\/local\/LICENSE is missing/],
    ["app/web/dist/licenses.txt", /web\/dist\/licenses\.txt is missing/],
    ["app/player/dist/licenses.txt", /player\/dist\/licenses\.txt does not name react/],
    ["app/licenses/README.md", /does not say where lightningcss's source is/],
    ["app/licenses/npm-packages.txt", /does not name left 1\.0\.0/],
    ["app/licenses/debian-packages.md", /does not name smbclient/],
    ["usr/share/doc/smbclient/copyright", /smbclient has no copyright file/],
    ["app/node_modules/left/LICENSE", /left@1\.0\.0: no licence text/],
  ])("goes red without %s", (file, why) => {
    image();
    rmSync(join(work, file));
    expect(problems().join("\n")).toMatch(why);
  });

  it("the Dockerfile puts them in and checks them", () => {
    const text = readFileSync("Dockerfile", "utf8");
    expect(text).toMatch(/^COPY .*\bLICENSE\b.* \.\/$/m);
    expect(text).toMatch(/^RUN .*licences\/image\.ts write && rm -r \/build$/m);
    // Docker without buildx builds it, too
    expect(text).not.toMatch(/^RUN --mount/m);
  });
});

it("code that the bundler adds itself has its maker's licence", () => {
  expect(bundlerOf("\0vite/preload-helper.js")).toBe("vite");
  expect(bundlerOf("\0rolldown/runtime.js")).toBe("rolldown");
  expect(bundlerOf("/app/web/src/vite/main.ts")).toBeUndefined();
});

describe("Loge Desktop", () => {
  it("every component has a place for its licence", () => {
    for (const [target, comps] of Object.entries(components))
      for (const name of Object.keys(comps)) expect(TEXT_OF[name], `${target} ${name}`).toBeDefined();
  });

  it("goes red for each text that is not in the package", () => {
    const names = Object.keys(components["linux-x64"] ?? {});
    const files = {
      "licenses/loge.txt": readFileSync("LICENSE", "utf8"),
      "licenses/node.txt": "Node.js is licensed for use as follows",
      "licenses/jellyfin.txt": "GNU GENERAL PUBLIC LICENSE\nVersion 2",
      "licenses/ffmpeg.txt": "GNU GENERAL PUBLIC LICENSE\nVersion 3",
      "licenses/gelato.txt": "GNU GENERAL PUBLIC LICENSE\nVersion 3",
      "licenses/icu.txt": "COPYRIGHT AND PERMISSION NOTICE",
      "runtime/aiostreams/LICENSE": "GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3",
      "licenses/jellyfin-nuget.md": "# The NuGet packages inside Jellyfin 1",
      "licenses/ffmpeg-libraries.md": "x\n| x264 | 1 |",
      "licenses/web-panel.txt": "SIL OPEN FONT LICENSE",
      "licenses/web-player.txt": "SIL OPEN FONT LICENSE",
      "licenses/npm-packages.txt": "\n  left 1.0.0  MIT\n",
      "licenses/README.md": `\n${names.map((n) => `| ${n} | 1 |`).join("\n")}\n`,
    };
    pkg("app", "left", "1.0.0", "MIT", { LICENSE: MIT });
    for (const [f, text] of Object.entries(files)) put(f, text);
    expect(licenceProblems(work, names, pins)).toEqual([]);
    for (const f of Object.keys(files)) {
      const kept = join(work, "kept");
      cpSync(join(work, f), kept);
      rmSync(join(work, f));
      expect(licenceProblems(work, names, pins).join("\n"), f).toContain(f);
      cpSync(kept, join(work, f));
    }
    expect(licenceProblems(work, [...names, "new-one"], pins).join("\n")).toContain("new-one: nobody said where");
    pkg("app", "lightningcss", "1.33.0", "MPL-2.0", { LICENSE: "Mozilla Public License" });
    expect(licenceProblems(work, names, pins).join("\n")).toContain("does not say where lightningcss's source is");
  });
});

describe("the libraries inside ffmpeg", () => {
  it("each pinned source has its licence and a pinned text, on every platform", () => {
    expect(libraryProblems(components, "ffmpeg", libraries)).toEqual([]);
    for (const target of Object.keys(components))
      expect(textsFor(libraries, target).length, target).toBeGreaterThan(25);
  });

  it("goes red for a new library, a new version of ffmpeg, and a library without a text", () => {
    const all = structuredClone(components);
    const linux = all["linux-x64"]?.ffmpeg as Components[string][string];
    const added = { name: "newlib", git: "https://example.org/newlib.git", commit: "a".repeat(40) };
    linux.sources?.push(added);
    expect(libraryProblems(all, "ffmpeg", libraries)).toEqual([`linux-x64: ${sourceKey(added)} has no notice`]);
    linux.sources?.pop();
    linux.version = "9.9";
    expect(libraryProblems(all, "ffmpeg", libraries)[0]).toMatch(/ffmpeg 9\.9, but the notices are of/);
    const n = structuredClone(libraries);
    const key = Object.keys(n.libraries).find((k) => k.startsWith("dav1d")) ?? "";
    (n.libraries[key] as LibraryNotices["libraries"][string]).files = [];
    expect(libraryProblems(components, "ffmpeg", n)).toEqual([`${key}: no licence text`]);
  });

  it("the list in the package has every library's text, and stops when one was not fetched", () => {
    const header = "/* a.h */\n/*\n * Copyright x\n *\n * Permission is hereby granted\n */\nint a;";
    const texts = Object.fromEntries(textsFor(libraries, "linux-x64").map((h) => [h, `text ${h}\n${header}`]));
    const md = libraryMarkdown(libraries, "linux-x64", texts, "source-ffmpeg-1.tar");
    for (const k of libraries.targets["linux-x64"] ?? []) expect(md).toContain(`| ${libraries.libraries[k]?.name} | `);
    expect(md).toContain("source-ffmpeg-1.tar");
    expect(() => libraryMarkdown(libraries, "linux-x64", {}, "")).toThrow(/was not fetched/);
    expect(leadingComment(header)).toBe("Copyright x\n\nPermission is hereby granted");
  });
});
