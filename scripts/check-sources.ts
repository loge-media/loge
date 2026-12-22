// CI guard: the repo must not name any indexer or stream add-on (users bring their own sources).
// The denylist holds only SHA-256 hashes of normalised names, so the names themselves never enter the repo.
// Every tracked text file is split into lowercase alphanumeric words; each word and each run of up to 4 adjacent words
// joined without separators ("the x bay" → "thexbay") is hashed and looked up.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function loadDenylist(path: string): Set<string> {
  return new Set(
    readFileSync(path, "utf8")
      .split("\n")
      .map((l) => l.replace(/#.*/, "").trim())
      .filter((l) => /^[0-9a-f]{64}$/.test(l)),
  );
}

/** Lines of `text` that contain a denylisted name (word or up to 4 joined adjacent words). */
export function scan(text: string, deny: Set<string>): { line: number; hash: string }[] {
  const hits: { line: number; hash: string }[] = [];
  text.split("\n").forEach((l, i) => {
    // camelCase ids count as words too ("someAddonId" → "some addon id").
    const words = l
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    for (let a = 0; a < words.length; a++) {
      let joined = "";
      for (let b = a; b < Math.min(words.length, a + 4); b++) {
        joined += words[b];
        const h = sha(joined);
        if (deny.has(h)) hits.push({ line: i + 1, hash: h.slice(0, 12) });
      }
    }
  });
  return hits;
}

function main(): number {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const deny = loadDenylist(`${root}scripts/denylist.sha256`);
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((f) => f && f !== "scripts/denylist.sha256" && f !== "pnpm-lock.yaml" && f !== "LICENSE");
  let bad = 0;
  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(root + f, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue; // binary
    for (const h of scan(text, deny)) {
      console.error(`${f}:${h.line}: names a content source (denylist hash ${h.hash}…)`);
      bad++;
    }
  }
  console.log(bad ? `${bad} finding(s)` : `ok: ${files.length} files, ${deny.size} denylisted names`);
  return bad ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main());
