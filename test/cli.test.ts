import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { versions } from "../src/catalog.ts";
import { HELP, parseCli, USAGE } from "../src/cli.ts";
import { acquireRunLock } from "../src/lock.ts";

const main = new URL("../src/main.ts", import.meta.url);
const loge = (...args: string[]) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [main.pathname, ...args], {
      env: { ...process.env, LOGE_DATA: "/nonexistent" },
    });
    const out = { stdout: "", stderr: "" };
    for (const k of ["stdout", "stderr"] as const)
      child[k].setEncoding("utf8").on("data", (t: string) => (out[k] += t));
    child.on("error", reject).on("close", (status) => resolve({ status, ...out }));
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
      values: { data: "/x", json: false, "skip-wire": true, "dry-run": false, force: false },
      positionals: ["apply"],
    });
    const s = parseCli([], { LOGE_DATA: "/srv/loge" });
    expect(s.kind === "run" && [s.cmd, s.values.data]).toEqual(["serve", "/srv/loge"]);
  });

  it("takes --dry-run for apply only: no other command may do its work for real with it", () => {
    const a = parseCli(["apply", "--dry-run"], {});
    expect(a.kind === "run" && a.values["dry-run"]).toBe(true);
    for (const other of [["import", "file", "--dry-run"], ["--dry-run"], ["job", "favourites", "--dry-run"]]) {
      const r = parseCli(other, {});
      expect(r.kind === "usage" && r.error).toMatch(/^--dry-run belongs to apply/);
    }
  });

  it("lists every command of the usage line in the help", () => {
    for (const c of ["serve", "apply", "doctor", "compose", "adopt", "password", "job", "export", "import", "version"])
      expect(HELP).toContain(`  ${c}`);
    expect(HELP.startsWith(USAGE)).toBe(true);
  });

  it("prints the help without a stack trace or Docker", async () => {
    expect(await loge("--help")).toEqual({ status: 0, stdout: HELP, stderr: "" });
  });

  it("prints the version", async () => {
    expect(await loge("version")).toEqual({ status: 0, stdout: `${versions.loge}\n`, stderr: "" });
  });

  it("exits 2 with the usage on an unknown option", async () => {
    const bad = await loge("apply", "--froce");
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain(USAGE);
    expect(bad.stderr).not.toMatch(/\n\s+at /);
  });

  it("exits 2 on an unknown command", async () => {
    const cmd = await loge("aply");
    expect(cmd.status).toBe(2);
    expect(cmd.stderr).toMatch(/^unknown command "aply"/);
  });

  it("exits 3 from a job while another run holds the lock, and stores nothing (#23)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-cli-"));
    writeFileSync(
      join(dir, "loge.yaml"),
      stringify({
        version: 1,
        mode: "hybrid",
        storage: { media: "/m", downloads: "/m/dl" },
        admin: { passwordFile: "/x" },
        plugins: ["core", "downloads", "streaming", "favourites"],
        sources: {
          debrid: { provider: "example", keyFile: join(dir, "debrid.key") },
          indexers: ["example-indexer"],
          streamAddons: ["example-addon"],
        },
      }),
    );
    const lock = acquireRunLock(dir, "panel apply");
    const job = await loge("job", "favourites", "--data", dir).finally(() => lock.release());
    expect(job).toEqual({
      status: 3,
      stdout: "",
      stderr: expect.stringMatching(/^panel apply is running since \d\d:\d\d\n$/),
    });
    expect(existsSync(join(dir, "state.json"))).toBe(false);
  });

  it("loads the controller only for a command that needs it", () => {
    // what main.ts imports before it knows the command, and what those files import in turn
    const seen = new Set<string>();
    const visit = (file: URL) => {
      if (seen.has(file.pathname)) return;
      seen.add(file.pathname);
      const source = stripTypeScriptTypes(readFileSync(file, "utf8")); // `import type` is gone, as when it runs
      for (const [, from] of source.matchAll(/^(?:import|export) [^;]*?"(\.[^"]+)";/gms))
        visit(new URL(from as string, file));
    };
    visit(main);
    expect([...seen].map((f) => f.slice(f.indexOf("/src/") + 5)).sort()).toEqual([
      "catalog.ts",
      "cli.ts",
      "lock.ts",
      "main.ts",
      "signals.ts",
    ]);
  });
});
