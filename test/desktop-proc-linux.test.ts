// What /proc says about a process that has ended (src/desktop/proc-linux.ts).
import { afterEach, describe, expect, it, vi } from "vitest";

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: (p: string) => (p === "/proc" ? [...files.keys(), "meminfo"] : fs.readdirSync(p)),
    readFileSync: (p: string, enc: "utf8") => {
      const pid = /^\/proc\/(\d+)\/stat$/.exec(p)?.[1];
      if (!pid) return fs.readFileSync(p, enc);
      const s = files.get(pid);
      if (s === undefined) throw new Error("ENOENT");
      return s;
    },
  };
});
const { linux } = await import("../src/desktop/proc-linux.ts");

/** /proc/<pid>/stat: pid, name, state, parent, group, …, start time as field 22. */
const stat = (pid: number, state: string, group: number, started: number) =>
  files.set(String(pid), `${pid} (a (b) c) ${state} 1 ${group} ${"0 ".repeat(16)}${started} 0 0\n`);

afterEach(() => files.clear());

describe("a process on Linux", () => {
  it("is found with its group while it runs", () => {
    stat(500, "S", 500, 1000);
    stat(501, "R", 500, 1001);
    stat(502, "S", 502, 1002);
    expect(linux.startedAt(501)).toBe("1001");
    expect(linux.groupOf(500, "1000")).toEqual([500, 501]);
  });

  it.each(["Z", "X"])("is gone in state %s, before and while the system collects it", (state) => {
    stat(501, state, 500, 1001);
    expect(linux.startedAt(501)).toBeUndefined();
    expect(linux.groupOf(500, "1000")).toEqual([]);
  });
});
