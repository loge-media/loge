// ./proc.ts on Linux: from /proc.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import type { Proc } from "./proc.ts";
import { signal } from "./proc-posix.ts";

function stat(pid: number): { group: number; started: string } | undefined {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, "utf8");
    // the command name (in brackets) may itself contain spaces and brackets
    const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
    // a zombie holds nothing any more and only waits to be collected; "X" is seen for a moment while that happens
    return f[0] === "Z" || f[0] === "X" ? undefined : { group: Number(f[2]), started: f[19] ?? "" };
  } catch {
    return undefined;
  }
}

/** In clock ticks since boot. */
const startedAt = (pid: number): string | undefined => stat(pid)?.started;

function groupOf(pid: number, started: string): number[] {
  const leader = startedAt(pid);
  if (leader !== undefined && leader !== started) return [];
  return readdirSync("/proc")
    .map(Number)
    .filter((p) => p > 1)
    .filter((p) => {
      const s = stat(p);
      return s?.group === pid && Number(s.started) >= Number(started);
    });
}

interface Row {
  local: string;
  remote: string;
  state: string;
  uid: number;
  inode: string;
}

const LISTEN = "0A";
const hex = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");
/** 127.0.0.1 as an IPv4 and as an IPv6 socket has it */
const LOOPBACK = ["0100007F", "0000000000000000FFFF00000100007F"];

function connections(): Row[] {
  return ["tcp", "tcp6"].flatMap((f) => {
    try {
      return readFileSync(`/proc/net/${f}`, "utf8")
        .trim()
        .split("\n")
        .slice(1)
        .map((l) => {
          const c = l.trim().split(/\s+/);
          return { local: c[1] ?? "", remote: c[2] ?? "", state: c[3] ?? "", uid: Number(c[7]), inode: c[9] ?? "" };
        });
    } catch {
      return [];
    }
  });
}

function listensOn(pid: number, port: number): boolean {
  const inodes = new Set(
    connections()
      .filter((r) => r.state === LISTEN && r.local.endsWith(`:${hex(port)}`))
      .map((r) => `socket:[${r.inode}]`),
  );
  try {
    return readdirSync(`/proc/${pid}/fd`).some((fd) => {
      try {
        return inodes.has(readlinkSync(`/proc/${pid}/fd/${fd}`));
      } catch {
        return false; // closed in the meantime
      }
    });
  } catch {
    return false;
  }
}

function peerUser(clientPort: number, serverPort: number): number | undefined {
  const at = (port: number) => LOOPBACK.map((a) => `${a}:${hex(port)}`);
  return connections().find((r) => at(clientPort).includes(r.local) && at(serverPort).includes(r.remote))?.uid;
}

export const linux: Proc = { startedAt, groupOf, signal, listensOn, peerUser };
