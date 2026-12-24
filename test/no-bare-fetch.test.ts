import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// The wiring steps and plugins talk to the services only through src/http.ts: it gives every call a timeout, keeps
// redirects manual and builds error messages without query strings. src/probe.ts and src/debrid.ts call fetch()
// themselves, each with its own AbortSignal.timeout, and are outside the folders checked here.
const ROOT = join(import.meta.dirname, "..");
const CHECKED = ["src/wire", "src/plugins"];

/**
 * Lines of `source` with a direct call of the global fetch. A method of the same name (`this.#o.fetch(`) and a `fetch(`
 * at the start of a string, such as the health check a container runs itself, are not calls from this process.
 */
function bareFetches(source: string): string[] {
  return source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("//") && !line.startsWith("*"))
    .filter((line) => /(?<![\w.$#`"'])fetch\s*\(/.test(line));
}

const files = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );

describe("no bare fetch() in the wiring (#16)", () => {
  it("finds none in src/wire and src/plugins", () => {
    const found = CHECKED.flatMap(files).flatMap((f) =>
      bareFetches(readFileSync(join(ROOT, f), "utf8")).map((line) => `${relative(ROOT, join(ROOT, f))}: ${line}`),
    );
    expect(found).toEqual([]);
  });

  it("would catch one", () => {
    expect(bareFetches('  const r = await fetch(base + "/x", { method: "DELETE" });')).toHaveLength(1);
    expect(bareFetches("return fetch(url);")).toHaveLength(1);
    expect(bareFetches("return await this.#o.fetch(url, init);")).toEqual([]);
    expect(bareFetches('const HEALTH = `fetch("http://127.0.0.1:1/x").then(...)`;')).toEqual([]);
    expect(bareFetches("// a bare fetch( here would skip the timeout")).toEqual([]);
  });
});
