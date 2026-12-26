// scripts/pull-images.sh, which CI runs before the smoke tests: with a `docker` that answers as told.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { versions } from "../src/catalog.ts";

const script = fileURLToPath(new URL("../scripts/pull-images.sh", import.meta.url));

/** a pull that stands still */
const STUCK = "stuck";

/** Runs the script; the first calls of `docker` fail with these errors, one each (or never end), the others work. */
function pull(errors: string[], ...names: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "loge-pull-"));
  errors.forEach((e, i) => {
    writeFileSync(join(dir, `error${i + 1}`), e);
  });
  writeFileSync(
    join(dir, "docker"),
    `#!/usr/bin/env bash
echo "$*" >> "${dir}/calls"
error="${dir}/error$(wc -l < "${dir}/calls" | tr -d ' ')"
[ "$(cat "$error" 2>/dev/null)" != "${STUCK}" ] || exec sleep 60
[ ! -e "$error" ] || { cat "$error" >&2; exit 1; }
`,
    { mode: 0o755 },
  );
  const r = spawnSync("bash", [script, ...names], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      PULL_WAITS: "0 0 0",
      PULL_LIMIT: errors.includes(STUCK) ? "2" : "60",
    },
  });
  const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
  return { ...r, calls };
}
const LIMIT = "Error response from daemon: error from registry: retry-after: 474.035µs, allowed: 44000/minute";

// macOS has no `timeout`; CI runs the script on Linux
describe.runIf(process.platform === "linux")("pulling the images for a CI job", () => {
  it("takes the pinned version of a service, and other images as they are", () => {
    const r = pull([], "jellyfin", "alpine:3.22");
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([`pull -q ${versions.images.jellyfin}`, "pull -q alpine:3.22"]);
  });

  it("tries again when the registry is busy, and goes on with the next image", () => {
    const r = pull([LIMIT, LIMIT], "bazarr", "sonarr");
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.split(" ").at(-1))).toEqual([
      versions.images.bazarr,
      versions.images.bazarr,
      versions.images.bazarr,
      versions.images.sonarr,
    ]);
  });

  it("ends a pull that stands still, and tries again", () => {
    const r = pull([STUCK], "sonarr");
    expect(r.status).toBe(0);
    expect(r.calls.length).toBeGreaterThan(1);
    expect(r.stderr).toContain("not through after 2 s");
    expect(r.stdout).toContain(`pulled ${versions.images.sonarr}`);
  });

  it("gives up after four tries, with the registry's words", () => {
    const r = pull(Array(9).fill(LIMIT), "bazarr", "sonarr");
    expect(r.status).toBe(1);
    expect(r.calls).toHaveLength(4);
    expect(r.stderr).toContain("allowed: 44000/minute");
  });

  it("does not repeat a pull of an image that does not exist, or a name that is not in versions.json", () => {
    const gone = pull(["Error response from daemon: manifest for x:1 not found: manifest unknown"], "x:1");
    expect([gone.status, gone.calls.length]).toEqual([1, 1]);
    const typo = pull([], "jelyfin");
    expect([typo.status, typo.calls.length]).toEqual([2, 0]);
  });
});
