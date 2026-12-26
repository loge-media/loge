// scripts/audit.ts, the CI job "audit": which advisories fail it.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type Advisory, judge, shipped } from "../scripts/audit.ts";

const advisory = (module_name: string, paths: string[], over: Partial<Advisory> = {}): Advisory => ({
  module_name,
  severity: "moderate",
  title: "a flaw",
  url: "https://example.org/advisory",
  patched_versions: ">=1.0.1",
  findings: [{ version: "1.0.0", paths }],
  ...over,
});

describe("known vulnerabilities in the packages", () => {
  it("counts what the server runs and what the pages bundle", () => {
    expect(judge([advisory("hono", [".>hono"])]).errors).toHaveLength(1);
    expect(judge([advisory("kysely", [".>better-auth>kysely"])]).errors).toHaveLength(1);
    expect(judge([advisory("hls.js", [".>hls.js"])]).errors).toHaveLength(1);
    // a package used by a tool and by the server
    expect(judge([advisory("zod", [".>@tanstack/router-plugin>zod", ".>zod"])]).errors).toHaveLength(1);
  });

  it("leaves out what only builds and tests, also behind an optional peer", () => {
    const vite = advisory("vite", [".>vite", ".>vitest>vite", ".>better-auth>vitest>@vitest/mocker>vite"], {
      severity: "critical",
    });
    expect(judge([vite])).toEqual({ errors: [], warnings: [] });
  });

  it("takes a list of paths that pnpm cut off as shipped", () => {
    expect(shipped(advisory("semver", Array(100).fill(".>vite>semver")))).toEqual(["1.0.0"]);
  });

  it("only warns when it is minor or cannot be fixed yet", () => {
    const { errors, warnings } = judge([
      advisory("hono", [".>hono"], { severity: "low" }),
      advisory("yaml", [".>yaml"], { severity: "high", patched_versions: undefined }),
    ]);
    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("No fixed version yet");
  });

  /** the script with a `pnpm` that prints this */
  function run(stdout: string) {
    const dir = mkdtempSync(join(tmpdir(), "loge-audit-"));
    writeFileSync(join(dir, "out"), stdout);
    writeFileSync(join(dir, "pnpm"), `#!/bin/sh\necho x >> "${dir}/calls"\ncat "${dir}/out"\nexit 1\n`, {
      mode: 0o755,
    });
    const r = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/audit.ts", import.meta.url))], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    return { ...r, calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n").length };
  }
  describe.runIf(process.platform !== "win32")("as a program", () => {
    it("tries again and then only warns when the registry does not answer", () => {
      const r = run("[ERROR] GET https://registry.example.org: fetch failed");
      expect(r.status).toBe(0);
      expect(r.calls).toBe(3);
      expect(r.stdout).toContain("::warning::the packages were not checked");
    });

    it("fails on a finding, passes without one", () => {
      const bad = run(JSON.stringify({ advisories: { 1: advisory("hono", [".>hono"]) } }));
      expect(bad.status).toBe(1);
      expect(bad.stdout).toContain("::error::hono 1.0.0 (moderate): a flaw. Fixed in >=1.0.1.");
      expect(run(JSON.stringify({ advisories: {} })).status).toBe(0);
    });
  });
});
