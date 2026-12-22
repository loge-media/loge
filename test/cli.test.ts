import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { versions } from "../src/catalog.ts";
import { HELP, parseCli, USAGE } from "../src/cli.ts";

const main = new URL("../src/main.ts", import.meta.url).pathname;
const loge = (...args: string[]) =>
  spawnSync(process.execPath, [main, ...args], {
    encoding: "utf8",
    env: { ...process.env, LOGE_DATA: "/nonexistent" },
  });

describe("command line", () => {
  it("asks for help with --help, -h and loge help", () => {
    for (const a of [["--help"], ["-h"], ["help"], ["apply", "--help"]]) expect(parseCli(a).kind).toBe("help");
  });

  it("asks for the version with --version and loge version", () => {
    expect(parseCli(["--version"]).kind).toBe("version");
    expect(parseCli(["version"]).kind).toBe("version");
  });

  it("turns an unknown option or a missing value into a usage error instead of throwing", () => {
    const a = parseCli(["apply", "--froce"]);
    expect(a.kind).toBe("usage");
    expect(a.kind === "usage" && a.error).toMatch(/--froce/);
    expect(parseCli(["export", "--out"]).kind).toBe("usage");
  });

  it("parses a normal run", () => {
    expect(parseCli(["apply", "--data", "/x", "--skip-wire"], {})).toEqual({
      kind: "run",
      cmd: "apply",
      values: { data: "/x", json: false, "skip-wire": true, force: false },
      positionals: ["apply"],
    });
    const s = parseCli([], { LOGE_DATA: "/srv/loge" });
    expect(s.kind === "run" && [s.cmd, s.values.data]).toEqual(["serve", "/srv/loge"]);
  });

  it("lists every command of the usage line in the help", () => {
    for (const c of ["serve", "apply", "doctor", "adopt", "password", "job", "export", "import", "version"])
      expect(HELP).toContain(`  ${c}`);
    expect(HELP.startsWith(USAGE)).toBe(true);
  });

  it("prints help and version without a stack trace or Docker, and exits 2 on a typo", () => {
    const h = loge("--help");
    expect([h.status, h.stderr]).toEqual([0, ""]);
    expect(h.stdout).toBe(HELP);
    const v = loge("version");
    expect([v.status, v.stdout.trim()]).toEqual([0, versions.loge]);
    const bad = loge("apply", "--froce");
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain(USAGE);
    expect(bad.stderr).not.toMatch(/\n\s+at /);
    const cmd = loge("aply");
    expect(cmd.status).toBe(2);
    expect(cmd.stderr).toMatch(/^unknown command "aply"/);
  });
});
