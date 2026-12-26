// The licences of npm packages that Loge passes on: read from the installed package, or, where a package brings no text,
// from scripts/licences/texts. Used by the two web builds (vite.ts), the server image (image.ts) and Loge Desktop
// (scripts/desktop/build.ts). What is missing or was never looked at stops the build (docs/release.md, "Notices").
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { COPYLEFT, licenseKind, packagesIn } from "../release/sources.ts";

export interface Notice {
  name: string;
  version: string;
  license: string;
  project: string;
  texts: { file: string; text: string }[];
}

const TEXTS = fileURLToPath(new URL("./texts/", import.meta.url));
const kept = (file: string) => ({ file, text: readFileSync(join(TEXTS, file), "utf8") });

/** Packages whose npm archive has no licence file, with the text of their repository (read 2026-12-26). */
const TEXT_BY_HAND: { name: RegExp; license: string; file: string }[] = [
  { name: /^@hono\/zod-validator$/, license: "MIT", file: "hono-middleware.txt" },
  // one native package per platform; the text is the one of "rolldown", built from the same repository
  { name: /^@rolldown\/binding-/, license: "MIT", file: "rolldown.txt" },
];

/**
 * Packages compiled into another package's published file, which its licence file does not mention: found by reading the
 * file. The version is the one the outer package's package.json pins to build with.
 */
const INSIDE: Record<string, { name: string; license: string; project: string; file: string }[]> = {
  "hls.js": [
    {
      name: "eventemitter3",
      license: "MIT",
      project: "https://github.com/primus/eventemitter3",
      file: "eventemitter3.txt",
    },
    {
      name: "url-toolkit",
      license: "Apache-2.0",
      project: "https://github.com/tjenkinson/url-toolkit",
      file: "url-toolkit.txt",
    },
  ],
};

const LICENCE_FILE = /^(licen[sc]e|copying|copyright|notice|ofl)([.-].*)?$/i;

interface PackageJson {
  name?: string;
  version?: string;
  license?: string | { type?: string };
  licenses?: { type?: string }[];
  homepage?: string;
  repository?: string | { url?: string };
  devDependencies?: Record<string, string>;
}

const webAddress = (p: PackageJson) => {
  const repo = typeof p.repository === "string" ? p.repository : (p.repository?.url ?? "");
  const url = repo
    .replace(/^git\+/, "")
    .replace(/^(git|ssh):\/\/(git@)?/, "https://")
    .replace(/^github:/, "https://github.com/")
    .replace(/\.git$/, "");
  if (/^https?:/.test(url)) return url;
  if (/^[\w.-]+\/[\w.-]+$/.test(url)) return `https://github.com/${url}`;
  return p.homepage ?? "";
};

/** The folder of the package a module belongs to; nothing for Loge's own files. */
export function packageDir(id: string): string | undefined {
  return /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)(?=[\\/]|$)/.exec(id.replace(/^\0/, ""))?.[1];
}

/** A package's notice, and those of what was compiled into it. */
export function readPackage(dir: string): Notice[] {
  const p = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageJson;
  const name = p.name ?? "";
  const license =
    typeof p.license === "string"
      ? p.license
      : (p.license?.type ?? (p.licenses ?? []).map((l) => l.type ?? "").join(" OR "));
  const texts = readdirSync(dir)
    .filter((f) => LICENCE_FILE.test(f) && statSync(join(dir, f)).isFile())
    .sort()
    .map((file) => ({ file, text: readFileSync(join(dir, file), "utf8") }));
  const hand = TEXT_BY_HAND.find((h) => h.name.test(name) && h.license === license);
  if (!texts.length && hand) texts.push(kept(hand.file));
  return [
    withTerms({ name, version: p.version ?? "", license, project: webAddress(p), texts }),
    ...(INSIDE[name] ?? []).map((x) => ({
      name: x.name,
      version: p.devDependencies?.[x.name] ?? "",
      license: x.license,
      project: x.project,
      texts: [kept(x.file)],
    })),
  ];
}

/** What a licence's own text must contain. A short notice that only links to it is completed (withTerms). */
const TERMS: [RegExp, RegExp][] = [
  [/^Apache-2\.0$/, /TERMS AND CONDITIONS FOR USE, REPRODUCTION/],
  [/^OFL-1\.1$/, /SIL OPEN FONT LICENSE/],
  [/^MIT$/, /Permission is hereby granted, free of charge/],
  [/^ISC$/, /Permission to use, copy, modify, and(\/or)? distribute/],
];

/** Apache-2.0 §4 asks for a copy of the licence, not for the short notice many projects have as their LICENSE. */
function withTerms(n: Notice): Notice {
  const full = n.texts.some((t) => TERMS[0]?.[1].test(t.text));
  if (n.license !== "Apache-2.0" || !n.texts.length || full) return n;
  return { ...n, texts: [...n.texts, kept("Apache-2.0.txt")] };
}

/** Why these notices may not ship as they are; empty when each has a known licence and its text. */
export function noticeProblems(notices: Notice[]): string[] {
  const out: string[] = [];
  for (const n of notices) {
    const who = `${n.name || "a package without a name"}@${n.version || "?"}`;
    if (!n.name || !n.version) out.push(`${who}: no name or version`);
    // a font under the OFL may be bundled with any program; elsewhere (scripts/release/sources.ts) there is none
    const kind = n.license === "OFL-1.1" ? "permissive" : licenseKind(n.license);
    if (kind === "unknown") out.push(`${who}: "${n.license}" is not a licence Loge knows (scripts/release/sources.ts)`);
    if (!n.texts.some((t) => t.text.trim())) {
      out.push(`${who}: no licence text (scripts/licences/notices.ts, TEXT_BY_HAND)`);
      continue;
    }
    const terms = TERMS.find(([l]) => l.test(n.license))?.[1];
    if (terms && !n.texts.some((t) => terms.test(t.text))) out.push(`${who}: its files do not hold ${n.license}`);
  }
  return out;
}

/** Every npm package installed below a folder's node_modules. */
export const installedIn = (dir: string): Notice[] =>
  sorted(
    [...packagesIn(join(dir, "node_modules"))].filter((d) => existsSync(join(d, "package.json"))).flatMap(readPackage),
  );

/** What is under a copyleft licence: a web bundle must not carry it without its source. */
export const copyleftOf = (notices: Notice[]) => notices.filter((n) => COPYLEFT.test(n.license));

export function sorted(notices: Notice[]): Notice[] {
  const one = new Map(notices.map((n) => [`${n.name}@${n.version}`, n]));
  const by = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...one.values()].sort((a, b) => by(a.name, b.name) || by(a.version, b.version));
}

const RULE = "-".repeat(80);

/** One readable file: the list, then each text once with the packages it belongs to. */
export function noticeText(title: string, intro: string, notices: Notice[]): string {
  const all = sorted(notices);
  const width = Math.max(...all.map((n) => n.name.length + n.version.length + 1), 0);
  const list = all.map((n) => `  ${`${n.name} ${n.version}`.padEnd(width)}  ${n.license}  ${n.project}`.trimEnd());
  const texts = new Map<string, string[]>();
  for (const n of all)
    for (const { text } of n.texts) {
      const body = text.replace(/\r\n/g, "\n").trim();
      if (body) texts.set(body, [...(texts.get(body) ?? []), `${n.name} ${n.version}`]);
    }
  return `${title}\n\n${intro.trim()}\n\n${list.join("\n")}\n\n${[...texts]
    .map(([text, who]) => `${RULE}\n${[...new Set(who)].join("\n")}\n${RULE}\n\n${text}\n`)
    .join("\n")}`;
}

/** Every package a list names must have been given its text below it: "name version" → present. */
export function namesIn(text: string): Set<string> {
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    const m = /^ {2}(\S+) (\S+) {2,}\S/.exec(line);
    if (m) names.add(`${m[1]} ${m[2]}`);
  }
  return names;
}
