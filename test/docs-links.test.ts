// The links between README.md and docs/, and the ones the program shows: every page, picture and heading they name is there.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const pages = [
  ...["README.md", "CONTRIBUTING.md", "SECURITY.md", "AGENTS.md"],
  ...readdirSync(join(root, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/${f}`),
];
const read = (path: string) => readFileSync(join(root, path), "utf8");
/** Without code, in which nothing is a link or a heading. */
const prose = (path: string) => read(path).replace(/^ *(```|~~~)[\s\S]*?^ *\1.*$/gm, "");

/** The addresses GitHub gives a page's headings, and the ones it sets itself with `<a id>`. */
function anchors(path: string): Set<string> {
  const text = prose(path);
  const out = new Set([...text.matchAll(/<a id="([^"]+)">/g)].map((m) => m[1] ?? ""));
  for (const [, heading = ""] of text.matchAll(/^#{1,6} +(.+)$/gm)) {
    const slug = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}_ -]/gu, "")
      .replace(/ /g, "-");
    let name = slug;
    for (let i = 1; out.has(name); i++) name = `${slug}-${i}`;
    out.add(name);
  }
  return out;
}

/** What is wrong with a link from `from`, or undefined. */
function problem(from: string, link: string): string | undefined {
  const [file = "", anchor] = link.split("#");
  const target = file ? relative(root, join(root, dirname(from), file)) : from;
  if (!existsSync(join(root, target))) return `${from}: ${link} is not there`;
  if (anchor && target.endsWith(".md") && !anchors(target).has(anchor)) return `${from}: ${link} has no such heading`;
}

it("has no dead links between its pages", () => {
  const dead = pages.flatMap((page) => {
    const text = prose(page).replace(/`[^`\n]*`/g, "");
    const links = [...text.matchAll(/\]\(([^)\s]+)\)|(?:src|srcset|href)="([^"]+)"/g)].map((m) => m[1] ?? m[2] ?? "");
    return links.filter((l) => !/^[a-z]+:/.test(l)).map((l) => problem(page, l));
  });
  expect(dead.filter(Boolean)).toEqual([]);
});

it("shows no dead links to its pages in the program", () => {
  const files = ["src", "web/src", "player/src", ".github"].flatMap((dir) =>
    readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).map((f) => join(dir, f)),
  );
  const links = files
    .filter((f) => /\.(tsx?|ya?ml)$/.test(f) && statSync(join(root, f)).isFile())
    .flatMap((f) => {
      const text = read(f);
      return [
        ...[...text.matchAll(/loge\/blob\/master\/([\w./-]+(?:#[\w-]+)?)/g)].map((m) => m[1] ?? ""),
        ...[...text.matchAll(/\bdocs\("([^"]+)"\)/g)].map((m) => `docs/${m[1]}`),
        ...[...text.matchAll(/loge-media\/loge(#[\w-]+)/g)].map((m) => `README.md${m[1]}`),
      ].map((link) => ({ f, link }));
    });
  expect(links.length).toBeGreaterThan(4);
  expect(links.flatMap(({ f, link }) => problem("README.md", link)?.replace("README.md", f) ?? [])).toEqual([]);
  // copies of Loge out there, and its website, still point at these places in the README
  expect([...anchors("README.md")]).toEqual(expect.arrayContaining(["run", "settings-in-a-volume-without-a-name"]));
});
