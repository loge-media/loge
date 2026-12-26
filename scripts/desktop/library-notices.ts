// The notices of the libraries linked into a program that Loge Desktop ships as its maker built it: read from
// scripts/desktop/notices/ffmpeg-<version>.json (written by ffmpeg-notices.ts), put into the package by build.ts.
import type { Components, Source } from "../release/sources.ts";

export interface LibraryNotices {
  of: string;
  generated: string;
  /** target → the keys (sourceKey) of what its build used */
  targets: Record<string, string[]>;
  libraries: Record<
    string,
    {
      name: string;
      license: string;
      project: string;
      /** not compiled in: only its declarations, or only for building */
      part?: "headers" | "build";
      /** with comment, the terms are the comment at the top of a source file */
      files: { name: string; sha256: string; comment?: true }[];
    }
  >;
  /** SHA-256 of a text → where the build gets it */
  texts: Record<string, string>;
}

/** One source at one version: its name and the start of what pins it. */
export const sourceKey = (s: Source): string =>
  `${s.name}@${"git" in s ? s.commit.slice(0, 12) : "svn" in s ? `r${s.rev}` : s.sha256.slice(0, 12)}`;

/** The first comment of a C file that states terms. */
export function leadingComment(code: string): string {
  const found = [...code.matchAll(/\/\*[\s\S]*?\*\//g)].map((m) => m[0]).find((c) => /permission is hereby/i.test(c));
  if (!found) throw new Error("no comment with the licence's terms");
  return found
    .replace(/^\/\*+|\*+\/$/g, "")
    .split("\n")
    .map((l) => l.replace(/^\s*\*? ?/, "").trimEnd())
    .join("\n")
    .trim();
}

/** What is wrong between the pinned sources and the notices; empty when every library has its texts. */
export function libraryProblems(all: Components, component: string, n: LibraryNotices): string[] {
  const out: string[] = [];
  for (const [target, comps] of Object.entries(all)) {
    const c = comps[component];
    if (!c) continue;
    if (!n.of.endsWith(` ${c.version}`))
      out.push(`${target}: ${component} ${c.version}, but the notices are of ${n.of}`);
    const want = new Set((c.sources ?? []).map(sourceKey));
    const have = new Set(n.targets[target] ?? []);
    for (const k of want) if (!have.has(k)) out.push(`${target}: ${k} has no notice`);
    for (const k of have) if (!want.has(k)) out.push(`${target}: ${k} has a notice, but is no source of ${component}`);
    for (const k of have) if (!n.libraries[k]) out.push(`${target}: ${k} has no entry`);
  }
  for (const [k, l] of Object.entries(n.libraries)) {
    if (!l.license) out.push(`${k}: no licence`);
    if (!l.files.length && l.part !== "build") out.push(`${k}: no licence text`);
    for (const f of l.files) {
      if (!/^[0-9a-f]{64}$/.test(f.sha256)) out.push(`${k}: ${f.name} is not pinned`);
      if (!/^https:\/\//.test(n.texts[f.sha256] ?? "")) out.push(`${k}: ${f.name} has no address`);
    }
  }
  return out;
}

/** The hashes of the texts one target's package needs. */
export const textsFor = (n: LibraryNotices, target: string): string[] => [
  ...new Set((n.targets[target] ?? []).flatMap((k) => n.libraries[k]?.files.map((f) => f.sha256) ?? [])),
];

const PART = { headers: "its headers only", build: "only for building, not in the program" };

/** licenses/ffmpeg-libraries.md of a package: each library, its licence, then the texts, each once. */
export function libraryMarkdown(
  n: LibraryNotices,
  target: string,
  texts: Record<string, string>,
  source: string,
): string {
  const libs = (n.targets[target] ?? []).map((k) => {
    const l = n.libraries[k];
    if (!l) throw new Error(`${k}: not in the notices`);
    return { ...l, key: k };
  });
  if (!libs.length) throw new Error(`${n.of}: no libraries for ${target}`);
  const blocks = new Map<string, string[]>();
  for (const l of libs)
    for (const f of l.files) {
      const text = texts[f.sha256];
      if (text === undefined) throw new Error(`${l.key}: ${f.name} was not fetched`);
      const body = (f.comment ? leadingComment(text) : text).replace(/\r\n/g, "\n").trim();
      if (!body) throw new Error(`${l.key}: ${f.name} is empty`);
      blocks.set(body, [...(blocks.get(body) ?? []), `${l.name} (${f.name})`]);
    }
  return `# The libraries inside ${n.of}

ffmpeg and ffprobe are one GPL-3.0-or-later build of jellyfin-ffmpeg (ffmpeg.txt), as its makers published it. These are
the sources its build recipe uses, each under its own licence. The source of all of them, at exactly these versions, is
in ${source}.

| Library | Version | Licence | From | |
|---|---|---|---|---|
${libs.map((l) => `| ${l.name} | ${l.key.slice(l.key.lastIndexOf("@") + 1)} | ${l.license} | ${l.project} | ${l.part ? PART[l.part] : ""} |`).join("\n")}

${[...blocks].map(([text, who]) => `## ${who.join(", ")}\n\n\`\`\`\`text\n${text}\n\`\`\`\`\n`).join("\n")}`;
}
