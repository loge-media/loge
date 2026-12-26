// NAS discovery for the storage dialogs: the shares of an SMB server (smbclient, shipped in the controller image), the
// exports of an NFS server (the MOUNT protocol over TCP, a few XDR words, no tool needed), and which protocol version
// mounts and what is inside: a throwaway Docker volume, so the same host kernel answers that mounts the share later.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { versions } from "./catalog.ts";
import { type Config, nasVolume, redactMountError } from "./config.ts";
import type { Docker } from "./docker.ts";
import {
  type DirListing,
  dropLeftoverProbes,
  ensureImage,
  inProbeVolume,
  LIST_SCRIPT,
  mountHint,
  oneProbeAtATime,
  parseListing,
  probeVolumeName,
  within,
} from "./storage.ts";

/** Versions tried in this order when Loge looks for one that mounts (newest first). */
export const SMB_VERSIONS = ["3.1.1", "3.0", "2.1", "2.0"];
export const NFS_VERSIONS = ["4.2", "4.1", "4", "3"];

/** A host name or an IP address (v6 in brackets or bare); nothing that could become an option of a command. */
export const SERVER_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?|\[?[0-9A-Fa-f:.]+\]?)$/;

// ------------------------------------------------------------------ SMB shares

export interface SmbLogin {
  server: string;
  user: string;
  domain?: string;
  password?: string;
}
export interface Share {
  name: string;
  comment: string;
}

export type Exec = (
  cmd: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ code: number; output: string; missing?: boolean }>;

const spawnExec: Exec = (cmd, args, timeoutMs) =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", LANG: "C" } });
    let output = "";
    p.stdout.on("data", (b: Buffer) => (output += b.toString()));
    p.stderr.on("data", (b: Buffer) => (output += b.toString()));
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: -1, output: e.message, missing: e.code === "ENOENT" });
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, output: code === null ? `${output}\ntimed out` : output });
    });
  });

/**
 * The disk shares an SMB server shows this login. The password goes to smbclient in an authentication file (0600, in a
 * private temp folder, removed right after), never on its command line, in the environment or in a log.
 */
export async function smbShares(login: SmbLogin, exec: Exec = spawnExec): Promise<Share[]> {
  if (!SERVER_RE.test(login.server)) throw new Error(`"${login.server}" is not a host name or IP address`);
  const dir = mkdtempSync(join(tmpdir(), "loge-smb-"));
  try {
    const args = ["-L", `//${login.server}`, "-g", "--timeout=10"];
    if (login.user) {
      const line = (k: string, v: string) => `${k}=${v.replace(/[\r\n]/g, "")}\n`;
      const auth = join(dir, "auth");
      writeFileSync(
        auth,
        line("username", login.user) +
          line("password", login.password ?? "") +
          (login.domain ? line("domain", login.domain) : ""),
        { mode: 0o600 },
      );
      args.push(`--authentication-file=${auth}`);
    } else {
      args.push("--no-pass"); // guest / anonymous
    }
    const r = await exec("smbclient", args, 25_000);
    if (r.missing) throw new Error("smbclient is not installed here (it is in Loge's image); type the share by hand");
    const shares = parseShares(r.output);
    if (r.code !== 0 && !shares.length) throw new Error(smbError(r.output, login.server));
    return shares;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `smbclient -L -g` lines: `Disk|name|comment`. Hidden ($) shares and printers/IPC are left out. */
export function parseShares(output: string): Share[] {
  const out: Share[] = [];
  for (const l of output.split("\n")) {
    const [type, name, ...comment] = l.trim().split("|");
    if (type !== "Disk" || !name || name.endsWith("$")) continue;
    out.push({ name, comment: comment.join("|") });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** smbclient's NT_STATUS codes in words. */
export function smbError(output: string, server: string): string {
  const s = output.match(/NT_STATUS_[A-Z_]+/)?.[0] ?? "";
  if (/LOGON_FAILURE|WRONG_PASSWORD|NO_SUCH_USER|ACCOUNT_|PASSWORD_/.test(s))
    return "The NAS refused this user name or password.";
  if (s === "NT_STATUS_ACCESS_DENIED") return "The NAS does not let this login list its shares.";
  if (s === "NT_STATUS_CONNECTION_REFUSED")
    return `${server} does not answer on the SMB port (445): is SMB switched on?`;
  if (/IO_TIMEOUT|HOST_UNREACHABLE|NETWORK_UNREACHABLE|CONNECTION_RESET/.test(s) || /timed out/.test(output))
    return `${server} is not reachable from this host.`;
  if (/UNSUCCESSFUL|BAD_NETWORK_NAME|NOT_FOUND|INVALID_PARAMETER/.test(s) || /resolve|Unknown host/i.test(output))
    return `Cannot find ${server}: check the name, or use its IP address.`;
  if (/NOT_SUPPORTED|PROTOCOL/.test(s)) return "The NAS speaks only SMB1, which Loge does not use. Switch on SMB2/3.";
  const first = output
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !/^(Disk|IPC|Printer)\|/.test(l));
  return `Listing the shares failed: ${first ?? "no answer"}`;
}

// ------------------------------------------------------------------ NFS exports (ONC RPC over TCP)

export interface NfsExport {
  path: string;
  /** who may mount it, as the server says (`*`, a network, host names) */
  clients: string[];
}

const PMAP = { prog: 100000, vers: 2, getport: 3 };
const MOUNT = { prog: 100005, vers: 3, export: 5 };

/** One RPC call message with AUTH_NULL, in a single record-marking fragment. */
export function rpcCall(xid: number, prog: number, vers: number, proc: number, args: number[] = []): Buffer {
  const words = [xid, 0, 2, prog, vers, proc, 0, 0, 0, 0, ...args];
  const b = Buffer.alloc(4 + words.length * 4);
  b.writeUInt32BE((0x80000000 | (words.length * 4)) >>> 0, 0);
  words.forEach((w, i) => {
    b.writeUInt32BE(w >>> 0, 4 + i * 4);
  });
  return b;
}

export class Xdr {
  private readonly b: Buffer;
  at: number;
  constructor(b: Buffer, at = 0) {
    this.b = b;
    this.at = at;
  }
  u32(): number {
    if (this.at + 4 > this.b.length) throw new Error("short RPC answer");
    const v = this.b.readUInt32BE(this.at);
    this.at += 4;
    return v;
  }
  str(): string {
    const n = this.u32();
    if (n > 65_536 || this.at + n > this.b.length) throw new Error("bad RPC answer");
    const s = this.b.toString("utf8", this.at, this.at + n);
    this.at += (n + 3) & ~3;
    return s;
  }
}

/** Check an RPC reply's header and return a reader at its results. */
export function rpcResult(reply: Buffer, xid: number): Xdr {
  const x = new Xdr(reply);
  if (x.u32() !== xid) throw new Error("RPC answer to another call");
  if (x.u32() !== 1) throw new Error("not an RPC reply");
  if (x.u32() !== 0) throw new Error("the server refused the RPC call");
  x.u32(); // verifier flavor
  const verifier = x.u32();
  x.at += (verifier + 3) & ~3; // its body
  const accept = x.u32();
  if (accept !== 0) throw new Error(accept === 1 ? "program not available" : `RPC error ${accept}`);
  return x;
}

/** MOUNT v3 EXPORT result: a linked list of (dir, linked list of groups). */
export function parseExports(x: Xdr): NfsExport[] {
  const out: NfsExport[] = [];
  while (x.u32() === 1) {
    const path = x.str();
    const clients: string[] = [];
    while (x.u32() === 1) clients.push(x.str());
    out.push({ path, clients });
    if (out.length > 1000) break;
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Send one RPC call over TCP and collect the reply's record fragments. */
export function rpcTcp(host: string, port: number, msg: Buffer, timeoutMs = 5000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: host.replace(/^\[|\]$/g, ""), port });
    let buf = Buffer.alloc(0);
    const parts: Buffer[] = [];
    const done = (e?: Error, r?: Buffer) => {
      sock.destroy();
      if (e) reject(e);
      else resolve(r as Buffer);
    };
    sock.setTimeout(timeoutMs, () => done(new Error("timed out")));
    sock.on("error", (e) => done(e));
    sock.on("connect", () => sock.write(msg));
    sock.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4) {
        const head = buf.readUInt32BE(0);
        const len = head & 0x7fffffff;
        if (len > 4 << 20) return done(new Error("RPC answer too large"));
        if (buf.length < 4 + len) return;
        parts.push(buf.subarray(4, 4 + len));
        buf = buf.subarray(4 + len);
        if (head & 0x80000000) return done(undefined, Buffer.concat(parts));
      }
    });
    sock.on("end", () => done(new Error("connection closed")));
  });
}

/** What `showmount -e` shows: the portmapper names mountd's port, mountd lists the exports. */
export async function nfsExports(server: string, pmapPort = 111): Promise<NfsExport[]> {
  if (!SERVER_RE.test(server)) throw new Error(`"${server}" is not a host name or IP address`);
  let port: number;
  try {
    const xid = (Math.random() * 0xffffffff) >>> 0;
    const r = await rpcTcp(
      server,
      pmapPort,
      rpcCall(xid, PMAP.prog, PMAP.vers, PMAP.getport, [MOUNT.prog, MOUNT.vers, 6, 0]),
    );
    port = rpcResult(r, xid).u32();
  } catch (e) {
    throw new Error(nfsError(e as NodeJS.ErrnoException, server));
  }
  if (!port)
    throw new Error(`${server} does not list its exports (NFSv4 only, or no mountd); type the export path below.`);
  try {
    const xid = (Math.random() * 0xffffffff) >>> 0;
    return parseExports(rpcResult(await rpcTcp(server, port, rpcCall(xid, MOUNT.prog, MOUNT.vers, MOUNT.export)), xid));
  } catch (e) {
    throw new Error(`${server} did not list its exports: ${(e as Error).message}`);
  }
}

function nfsError(e: NodeJS.ErrnoException, server: string): string {
  if (e.code === "ECONNREFUSED")
    return `${server} does not list its exports (no portmapper; NFSv4 only?); type the export path below.`;
  if (e.code === "ENOTFOUND" || e.code === "EAI_AGAIN")
    return `Cannot find ${server}: check the name, or use its IP address.`;
  if (/timed out|EHOSTUNREACH|ENETUNREACH/.test(`${e.code} ${e.message}`))
    return `${server} is not reachable from this host.`;
  return `Asking ${server} for its exports failed: ${e.message}`;
}

// ------------------------------------------------------------------ mount probe and folders on the share

export interface NasListing extends DirListing {
  /** the protocol version that mounted */
  version: string;
  /** each version that did not, with Docker's reason (passwords masked) */
  failed: { version: string; error: string }[];
}

/** Listings that run or wait, by share, login, folder and versions: the same one asked for again gets the same answer. */
const listings = new WeakMap<Docker, Map<string, Promise<NasListing>>>();

/**
 * Mount the share in a throwaway volume (read-only, as the real one would be mounted, but for `version` in turn) and list
 * the folders at `path` inside it. Stops at the first version that mounts, or when the reason is not the version (wrong
 * login, no such SMB share). Each version gets `timeoutMs` in all, the mount included.
 */
export async function listNas(
  docker: Docker,
  c: Config,
  path: string,
  tryVersions: string[],
  timeoutMs = 30_000,
): Promise<NasListing> {
  const running = listings.get(docker) ?? new Map<string, Promise<NasListing>>();
  listings.set(docker, running);
  // the volume's options hold the login, so another password is another listing
  const share = c.storage.nas && nasVolume(c, "/", "media").driverOpts;
  const key = JSON.stringify([c.storage.nas, share, path, tryVersions, timeoutMs]);
  const same = running.get(key);
  if (same) return same;
  const listing = oneProbeAtATime(() => probeNas(docker, c, path, tryVersions, timeoutMs)).finally(() =>
    running.delete(key),
  );
  running.set(key, listing);
  return listing;
}

async function probeNas(
  docker: Docker,
  c: Config,
  path: string,
  tryVersions: string[],
  timeoutMs: number,
): Promise<NasListing> {
  const nas = c.storage.nas;
  if (!nas) throw new Error("no NAS configured");
  if (!SERVER_RE.test(nas.server)) throw new Error(`"${nas.server}" is not a host name or IP address`);
  const p = posix.normalize(`/${path}`).replace(/\/+$/, "") || "/";
  const helper = versions.images.helper as string;
  await ensureImage(docker, helper);
  // a leftover whose mount still hangs holds up its removal as well
  await within(dropLeftoverProbes(docker), 5000, "").catch(() => {});
  const failed: NasListing["failed"] = [];
  for (const version of tryVersions) {
    const cfg = { ...c, storage: { ...c.storage, nas: { ...nas, version } } } as Config;
    const vol = nasVolume(cfg, "/", "media");
    const name = probeVolumeName(vol.name);
    try {
      const r = await inProbeVolume(
        docker,
        name,
        vol.driverOpts,
        () =>
          docker.runOnce(
            helper,
            ["sh", "-c", LIST_SCRIPT, "sh", `/nas${p === "/" ? "" : p}`],
            [`${name}:/nas:ro`],
            "none",
            undefined,
            timeoutMs,
          ),
        timeoutMs,
      );
      return { ...parseListing(p, r.output), version, failed };
    } catch (e) {
      const raw = (e as Error).message;
      const error = mountHint(raw) + redactMountError(raw);
      failed.push({ version, error });
      // a refused login or a missing share is the same for every version; NFSv4 can miss a path that v3 has (the
      // server's v4 pseudo-root differs), so for NFS only a refusal ends the search
      const final = nas.type === "smb" ? /permission denied|EACCES|no such file|ENOENT/i : /permission denied|EACCES/i;
      if (final.test(raw)) break;
    }
  }
  const last = failed[failed.length - 1];
  const tried = failed.map((f) => f.version).join(", ");
  throw new Error(`${nas.type.toUpperCase()} ${tried} did not mount. ${last?.error ?? ""}`.trim());
}
