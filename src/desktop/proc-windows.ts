// ./proc.ts on Windows: through the small program in the bundle (scripts/desktop/files/windows/helper.cs), because Node
// itself can neither list processes and connections nor send a signal there. A call takes some 100 ms.
import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import type { Proc } from "./proc.ts";

const HELPER = "loge-helper.exe";
export const helperPath = () =>
  process.env.LOGE_DESKTOP_HELPER ?? fileURLToPath(new URL(`../../../runtime/${HELPER}`, import.meta.url));

/** Its output, or undefined when it answers "no" (exit code 1). */
export function helper(...args: string[]): string | undefined {
  const r = spawnSync(helperPath(), args, { encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: 1 << 24 });
  if (r.status === 0) return r.stdout;
  if (r.status === 1) return undefined;
  throw new Error(`${HELPER} ${args[0]}: ${r.error?.message ?? (r.stderr.trim() || `exit code ${r.status}`)}`);
}

export interface Row {
  pid: number;
  parent: number;
  /** 100 ns steps since 1601 */
  started: string;
  /** the program; empty when not known */
  path: string;
}

/** One line per process: "pid parent started path". */
export const parseList = (text: string): Row[] =>
  text.split("\n").flatMap((l) => {
    const m = /^(\d+) (\d+) (\d+) ?(.*?)\r?$/.exec(l);
    return m ? [{ pid: Number(m[1]), parent: Number(m[2]), started: m[3] ?? "", path: m[4] ?? "" }] : [];
  });

export const processes = () => parseList(helper("list") ?? "");

const list = () => {
  const all = processes();
  // this process at least is there: no answer must not pass for "nobody left"
  if (!all.length) throw new Error("the running processes cannot be listed");
  return all;
};

/**
 * The process and what it started. Windows keeps the number of a parent that is gone and may give it to a new process, so a
 * child counts only when it is not older than its parent, and nothing counts when the number has a new owner.
 */
export function family(all: Row[], pid: number, started: string): number[] {
  const head = all.find((r) => r.pid === pid);
  if (head && head.started !== started) return [];
  const out = head ? [pid] : [];
  const todo = [{ pid, started }];
  for (let p = todo.pop(); p; p = todo.pop())
    for (const c of all)
      if (c.parent === p.pid && c.pid !== pid && !out.includes(c.pid) && BigInt(c.started) >= BigInt(p.started)) {
        out.push(c.pid);
        todo.push(c);
      }
  return out;
}

const startedAt = (pid: number) => list().find((r) => r.pid === pid)?.started;
const groupOf = (pid: number, started: string) => family(list(), pid, started);

function signal(pid: number, started: string | undefined, sig: "SIGTERM" | "SIGKILL"): void {
  // Ctrl+Break in the service's own, invisible console: Jellyfin ends in order, and AIOStreams' preload turns it into a SIGTERM.
  // Without a console of its own (gone, or sharing the one of a terminal) the helper refuses, and it ends the hard way.
  if (sig === "SIGTERM" && helper("break", String(pid), ...(started ? [started] : [])) !== undefined) return;
  if (!started) return; // without its start time, a number may be anybody's
  // again, for what was started while the others were being ended
  for (let i = 0; i < 3; i++) {
    const all = list();
    const left = family(all, pid, started);
    if (!left.length) return;
    const when = new Map(all.map((r) => [r.pid, r.started]));
    // the helper checks each start time again on the handle it ends the process with
    helper("kill", ...left.flatMap((p) => [String(p), when.get(p) ?? "0"]));
  }
}

export const windows: Proc = {
  startedAt,
  groupOf,
  signal,
  listensOn: (pid, port) => helper("listens", String(pid), String(port)) !== undefined,
  // Windows has no user numbers, Node says -1 for everybody. The helper compares the accounts.
  peerUser: (clientPort, serverPort) =>
    helper("mine", String(clientPort), String(serverPort)) === undefined ? undefined : userInfo().uid,
};
