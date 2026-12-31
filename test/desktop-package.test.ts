// What the .deb does when it goes (scripts/desktop/files/prerm): the real script, with a folder of the test in place of
// /opt/loge-desktop and shell scripts in place of Loge and its services.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const files = new URL("../scripts/desktop/files/", import.meta.url);
const started: ChildProcess[] = [];
const folders: string[] = [];
afterEach(() => {
  for (const p of started.splice(0)) p.kill("SIGKILL");
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});

function install() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loge-package-")));
  folders.push(root);
  mkdirSync(join(root, "runtime/jellyfin-server"), { recursive: true });
  mkdirSync(join(root, "app/src/desktop"), { recursive: true });
  // a program is known by its file: a shell of the package's own
  for (const f of ["runtime/node", "runtime/jellyfin-server/jellyfin"])
    copyFileSync(realpathSync("/bin/sh"), join(root, f));
  const log = join(root, "log");
  writeFileSync(log, "");
  const waits = (name: string, last = "") =>
    `trap '${last}echo ${name} >> "${log}"; exit 0' TERM\necho ${name} up >> "${log}"\nwhile :; do sleep 0.05; done\n`;
  writeFileSync(join(root, "service"), waits("service"));
  writeFileSync(
    join(root, "app/src/desktop/main.ts"),
    `"${root}/runtime/jellyfin-server/jellyfin" "${root}/service" &\n${waits("loge", "kill $!; wait $!; ")}`,
  );
  writeFileSync(
    join(root, "prerm"),
    readFileSync(new URL("prerm", files), "utf8").replace("root=/opt/loge-desktop", `root=${root}`),
  );
  const start = (program: string, ...args: string[]) => {
    const p = spawn(program, args, { stdio: "ignore" });
    started.push(p);
    return p;
  };
  const lines = () => readFileSync(log, "utf8").trim().split("\n");
  return {
    root,
    lines,
    loge: () => start(join(root, "runtime/node"), join(root, "app/src/desktop/main.ts"), "run"),
    service: () => start(join(root, "runtime/jellyfin-server/jellyfin"), join(root, "service")),
    other: () => start("/bin/sh", join(root, "service")),
    up: (n: number) => vi.waitFor(() => expect(lines().filter((l) => l.endsWith(" up"))).toHaveLength(n), 5000),
    prerm: async (...args: string[]) => (await promisify(execFile)("/bin/sh", [join(root, "prerm"), ...args])).stdout,
  };
}
const alive = (p: ChildProcess) => p.exitCode === null && p.signalCode === null;

describe.runIf(process.platform === "linux")("the Linux package", () => {
  it("ends Loge when it is removed, and lets it end its services in order", async () => {
    const t = install();
    const loge = t.loge();
    // another program, although it has a path of the package in its command line
    const other = t.other();
    await t.up(3);
    expect(await t.prerm("remove")).toContain("Loge is still running");
    expect(t.lines().slice(3)).toEqual(["service", "loge"]);
    await vi.waitFor(() => expect(alive(loge)).toBe(false));
    expect(alive(other)).toBe(true);
    // nothing left to end: nothing to say
    expect(await t.prerm("remove")).toBe("");
  });

  it("ends the services a killed Loge has left behind, also of files that were replaced meanwhile", async () => {
    const t = install();
    const service = t.service();
    await t.up(1);
    const program = join(t.root, "runtime/jellyfin-server/jellyfin");
    rmSync(program);
    copyFileSync(realpathSync("/bin/sh"), program);
    await t.prerm("remove");
    expect(t.lines()).toEqual(["service up", "service"]);
    await vi.waitFor(() => expect(alive(service)).toBe(false));
  });

  it("leaves it running when another version takes its place", async () => {
    const t = install();
    const loge = t.loge();
    await t.up(2);
    for (const args of [
      ["upgrade", "9.9.9+desktop1"],
      ["deconfigure", "in-favour", "x", "1"],
      ["failed-upgrade", "1"],
      [],
    ])
      expect(await t.prerm(...args)).toBe("");
    expect(alive(loge)).toBe(true);
    expect(t.lines()).toHaveLength(2);
    loge.kill();
    await vi.waitFor(() => expect(alive(loge)).toBe(false));
  });
});
