// How the launcher (start menu entry, `loge-desktop stop`) talks to the running Loge: HTTP over a Unix socket in a folder
// only this user can open. So neither another user of the computer nor a web page can ask for a sign-in or a stop.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface Status {
  version: string;
  /** which build of the bundle runs (buildId) */
  build: string;
  state: "starting" | "running" | "stopping";
  pid: number;
  /** the panel's address; unset while Loge is still starting */
  url?: string;
  /** the player's address */
  player?: string;
  services: Record<string, string>;
}

/** Whether the running Loge is the one a window started: its process, of its version. What is not given counts as the same. */
export const ownLoge = (s: Status, own: { pid?: number; version?: string }) =>
  (own.pid === undefined || own.pid === s.pid) && (own.version === undefined || own.version === s.version);

export interface ControlHandlers {
  status: () => Status;
  /** an address that opens the panel signed in, valid once and for a minute */
  open: () => string;
  /** whether the wizard is through */
  setupDone?: () => boolean;
  stop: () => void;
}

const lockFile = (dataDir: string) => join(dataDir, "instance.lock");
const busy = (e: unknown) => (e as { errcode?: number }).errcode === 5; // SQLITE_BUSY
/** An open database that nobody refers to is closed by the garbage collector, and the lock with it. */
const held = new Set<DatabaseSync>();

export interface Instance {
  release(): void;
}

/**
 * One Loge per data folder. Node cannot lock a file, but the SQLite in it can: the lock on this empty database is the
 * system's, which takes it back the moment the process is gone, however it ended. Undefined: another Loge has it.
 */
export function acquireInstance(dataDir: string): Instance | undefined {
  // instanceHeld() below holds it for a moment, too
  const db = new DatabaseSync(lockFile(dataDir), { timeout: 500 });
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (e) {
    db.close();
    if (busy(e)) return undefined;
    throw e;
  }
  held.add(db);
  return {
    release: () => {
      if (held.delete(db)) db.close();
    },
  };
}

/** Whether some Loge holds the lock. */
export function instanceHeld(dataDir: string): boolean {
  if (!existsSync(lockFile(dataDir))) return false;
  const db = new DatabaseSync(lockFile(dataDir), { readOnly: true });
  try {
    db.prepare("SELECT count(*) FROM sqlite_master").get();
    return false;
  } catch (e) {
    if (busy(e)) return true;
    throw e;
  } finally {
    db.close();
  }
}

/** The answer's proof that it comes from the Loge that wrote the key into the data folder. */
const proof = (key: string, nonce: string) => createHmac("sha256", key).update(nonce).digest();

/**
 * Only for the process that holds the instance lock: a socket file that is there already is a leftover. With a key (the
 * note in the data folder), every answer proves that it knows it: a Windows pipe's name is no secret, and once this Loge
 * has ended, another account could take it and answer in its place.
 */
export function serveControl(path: string, h: ControlHandlers, key?: string): Promise<{ close(): void }> {
  // a Windows pipe goes with the process
  const file = !path.startsWith("\\\\");
  if (file) rmSync(path, { force: true });
  const server = createServer((req, res) => {
    const answer = (status: number, body: unknown) => {
      const nonce = req.headers["x-loge-nonce"];
      res.writeHead(status, {
        "Content-Type": "application/json",
        Connection: "close",
        ...(key && typeof nonce === "string" ? { "X-Loge-Proof": proof(key, nonce).toString("hex") } : {}),
      });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === "GET" && req.url === "/status") return answer(200, h.status());
      if (req.method === "POST" && req.url === "/open")
        return answer(200, { url: h.open(), setupDone: !!h.setupDone?.() });
      if (req.method === "POST" && req.url === "/stop") {
        answer(200, { ok: true });
        return h.stop();
      }
      answer(404, { error: "unknown command" });
    } catch (e) {
      answer(503, { error: (e as Error).message });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () =>
      resolve({
        close: () => {
          server.close();
          if (file) rmSync(path, { force: true });
        },
      }),
    );
  });
}

/** Ask the running Loge; undefined when none answers, or one that cannot prove the key. */
export function ask<T>(path: string, method: "GET" | "POST", url: string, key?: string): Promise<T | undefined> {
  const nonce = randomBytes(16).toString("hex");
  return new Promise((resolve, reject) => {
    const headers = key ? { "X-Loge-Nonce": nonce } : {};
    const req = request({ socketPath: path, method, path: url, headers, timeout: 5000 }, (res) => {
      if (key) {
        const got = Buffer.from(String(res.headers["x-loge-proof"] ?? ""), "hex");
        const want = proof(key, nonce);
        if (got.length !== want.length || !timingSafeEqual(got, want)) {
          res.resume();
          return resolve(undefined);
        }
      }
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => {
        text += d;
      });
      res.on("end", () => {
        try {
          const body = JSON.parse(text) as T & { error?: string };
          if (res.statusCode === 200) resolve(body);
          else reject(new Error(body.error ?? `${res.statusCode}`));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.once("timeout", () => req.destroy(new Error("Loge does not answer")));
    req.once("error", (e: NodeJS.ErrnoException) =>
      ["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(e.code ?? "") ? resolve(undefined) : reject(e),
    );
    req.end();
  });
}
