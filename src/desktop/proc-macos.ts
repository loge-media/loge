// ./proc.ts on macOS, which has no /proc: from the system's own ps and lsof. A call takes some 50 ms, so ask only when it
// matters: at a start, a sign-in, the clean-up.
import { spawnSync } from "node:child_process";
import type { Proc } from "./proc.ts";
import { signal } from "./proc-posix.ts";

/** The output, also of a failure: both programs end with 1 when they find nothing. */
const run = (cmd: string, args: string[]) =>
  // the times in UTC and English: they are compared, also across a change of the time zone
  spawnSync(cmd, args, {
    encoding: "utf8",
    env: { LC_ALL: "C", TZ: "UTC0" },
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  }).stdout ?? "";

interface Row {
  pid: number;
  group: number;
  started: string;
}

/** `ps -o pid=,pgid=,stat=,lstart=`: "  501   501 Ss   Mon Dec 21 13:13:07 2026" */
export function parsePs(text: string): Row[] {
  return text.split("\n").flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(l);
    // Z: a zombie holds nothing any more and only waits to be collected
    if (!m?.[4] || m[3]?.startsWith("Z")) return [];
    return [{ pid: Number(m[1]), group: Number(m[2]), started: String(Date.parse(`${m[4]} UTC`) / 1000) }];
  });
}
const ps = (...which: string[]) => parsePs(run("/bin/ps", [...which, "-o", "pid=,pgid=,stat=,lstart="]));

const startedAt = (pid: number) => ps("-p", String(pid))[0]?.started;

function groupOf(pid: number, started: string): number[] {
  const all = ps("-A");
  // this process at least is there: no answer must not pass for "nobody left"
  if (!all.length) throw new Error("the running processes cannot be listed (ps)");
  const leader = all.find((r) => r.pid === pid);
  if (leader && leader.started !== started) return [];
  return all.filter((r) => r.pid > 1 && r.group === pid && Number(r.started) >= Number(started)).map((r) => r.pid);
}

function listensOn(pid: number, port: number): boolean {
  const out = run("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"]);
  return out.split("\n").includes(`p${pid}`);
}

/**
 * `lsof -Fun`: per process a line "u501", then one "n127.0.0.1:52000->127.0.0.1:28080" per connection. The user whose
 * process has the client's end.
 */
export function parsePeer(text: string, clientPort: number, serverPort: number): number | undefined {
  let user: number | undefined;
  for (const l of text.split("\n")) {
    if (l.startsWith("u")) user = Number(l.slice(1));
    if (l === `n127.0.0.1:${clientPort}->127.0.0.1:${serverPort}`) return user;
  }
  return undefined;
}

// lsof shows a user the connections of their own processes only: somebody else's is "not known", which refuses it as well
const peerUser = (clientPort: number, serverPort: number) =>
  parsePeer(run("/usr/sbin/lsof", ["-nP", `-iTCP:${clientPort}`, "-Fun"]), clientPort, serverPort);

export const macos: Proc = { startedAt, groupOf, signal, listensOn, peerUser };
