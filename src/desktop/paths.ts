// Where Loge Desktop finds what it ships (the bundle, read-only) and where it keeps what belongs to the user.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { isAbsolute, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { helper } from "./proc-windows.ts";

/** The programs of the bundle, laid out by scripts/desktop/build.ts next to the app folder. */
export interface Bundle {
  node: string;
  /** Jellyfin's own folder: the server looks for its files relative to it */
  jellyfin: string;
  ffmpeg: string;
  ffprobe: string;
  aiostreams: string;
  /** Gelato's files with their meta.json; without them the wiring installs it from its repository, as on a server */
  gelato?: string;
}

const RUNTIME = fileURLToPath(new URL("../../../runtime", import.meta.url));

export function bundle(root = process.env.LOGE_DESKTOP_RUNTIME ?? RUNTIME, platform = process.platform): Bundle {
  const gelato = join(root, "gelato");
  const exe = platform === "win32" ? ".exe" : "";
  const b = {
    node: join(root, `node${exe}`),
    jellyfin: join(root, "jellyfin-server"),
    ffmpeg: join(root, "ffmpeg", `ffmpeg${exe}`),
    ffprobe: join(root, "ffmpeg", `ffprobe${exe}`),
    aiostreams: join(root, "aiostreams"),
  };
  const missing = Object.values(b).filter((p) => !existsSync(p));
  if (missing.length) throw new Error(`Loge Desktop is incomplete, install it again (missing: ${missing.join(", ")})`);
  return { ...b, ...(existsSync(gelato) ? { gelato } : {}) };
}

const absolute = (p: string | undefined) => (p && isAbsolute(p) ? p : undefined);

export interface Dirs {
  /** loge.yaml, state.json, secrets/, panel.db, and one folder per service */
  data: string;
  /** may be deleted at any time while Loge is stopped */
  cache: string;
  logs: string;
}

export function dirs(env: NodeJS.ProcessEnv = process.env, home = homedir(), platform = process.platform): Dirs {
  // the rules of that system's paths, also when another one asks (the tests)
  const path = platform === "win32" ? win32 : posix;
  const absolute = (p: string | undefined) => (p && path.isAbsolute(p) ? p : undefined);
  const join = path.join;
  const own = absolute(env.LOGE_DESKTOP_DATA);
  if (platform === "win32" && !own) {
    // the local, not the roaming profile: gigabytes of cache and a database that must not be copied around a network
    const data = join(absolute(env.LOCALAPPDATA) ?? join(home, "AppData", "Local"), "Loge");
    return { data, cache: join(data, "cache"), logs: join(data, "logs") };
  }
  if (platform === "darwin" && !own) {
    const data = join(home, "Library", "Application Support", "Loge");
    return { data, cache: join(home, "Library", "Caches", "Loge"), logs: join(data, "logs") };
  }
  const data = own ?? join(absolute(env.XDG_DATA_HOME) ?? join(home, ".local", "share"), "loge-desktop");
  const cache = own ? join(own, "cache") : join(absolute(env.XDG_CACHE_HOME) ?? join(home, ".cache"), "loge-desktop");
  return { data, cache, logs: join(data, "logs") };
}

/** Windows: checked once per process, the helper takes a moment. */
const checked = new Set<string>();

/** A folder only this user can enter; refuses one that somebody else made (a shared /tmp). Returns its real path. */
export function privateDir(path: string): string {
  if (process.platform === "win32") return privateDirWindows(path);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const s = lstatSync(path);
  if (!s.isDirectory() || s.uid !== userInfo().uid || (s.mode & 0o077) !== 0)
    throw new Error(`${path} must be a folder that belongs to you and that nobody else can open`);
  return realpathSync(path);
}

/**
 * Windows has no modes: the helper gives a new folder an access list of its own (this user, the system, administrators) and
 * refuses one where somebody else may enter. Inside it, files and folders inherit that list.
 */
function privateDirWindows(path: string): string {
  const created = mkdirSync(path, { recursive: true });
  const real = realpathSync.native(path);
  if (checked.has(real)) return real;
  if (helper(created ? "protect" : "private", real) === undefined)
    throw new Error(`${path} must be a folder that belongs to you and that nobody else can open`);
  checked.add(real);
  return real;
}

/**
 * The folders to work with. By the data folder's real path, whatever was typed: the lock and the control socket are named
 * after it, and two names for one folder must not mean two Loges in it.
 */
export function openDirs(env: NodeJS.ProcessEnv = process.env): Dirs {
  const d = dirs(env);
  // a link to another disk is fine here; what counts is the folder it leads to
  const data = privateDir(existsSync(d.data) ? realpathSync.native(d.data) : d.data);
  return { data, cache: absolute(env.LOGE_DESKTOP_DATA) ? join(data, "cache") : d.cache, logs: join(data, "logs") };
}

/** Names one build of the bundle; two packages of the same Loge version may ship other services. */
export function buildId(): string {
  try {
    return readFileSync(new URL("../../build-id", import.meta.url), "utf8").trim();
  } catch {
    return "source";
  }
}

/** One name per data folder: two data folders are two independent installs. */
export const instanceId = (dataDir: string) => createHash("sha256").update(dataDir).digest("hex").slice(0, 12);

/** macOS allows 103 bytes, Linux 107. */
const SOCKET_PATH_MAX = 103;

/**
 * The control socket (src/desktop/control.ts). On Linux in the session's runtime folder, for socket paths must be short. macOS
 * has no such folder and empties the temporary one of what lies there for some days, so it is in the data folder there.
 */
export function socketPath(dataDir: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  // Windows: a named pipe. Every user sees their names, so this one is new at every start and not to be guessed: nobody can
  // make it first and answer in Loge's place. The launcher finds it in the note in the data folder.
  if (platform === "win32")
    return `\\\\.\\pipe\\loge-desktop-${instanceId(dataDir)}-${randomBytes(16).toString("hex")}`;
  const inData = join(dataDir, "run", "control.sock");
  if (platform === "darwin" && Buffer.byteLength(inData) <= SOCKET_PATH_MAX) {
    privateDir(join(dataDir, "run"));
    return inData;
  }
  const base = absolute(env.XDG_RUNTIME_DIR);
  const name = `loge-desktop-${instanceId(dataDir)}`;
  const usable = base && existsSync(base);
  return join(privateDir(usable ? join(base, name) : join(tmpdir(), `${name}-${userInfo().uid}`)), "control.sock");
}

const socketNote = (dataDir: string) => join(dataDir, "control");
/**
 * For launchers whose environment says otherwise (another session, ssh, cron): where this Loge's socket is, and the key its
 * answers prove (src/desktop/control.ts). In the data folder, which only this user can open.
 */
export const noteSocket = (dataDir: string, path: string, key: string) =>
  writeFileSync(socketNote(dataDir), `${path}\n${key}\n`, { mode: 0o600 });
/** The socket of the Loge that runs or ran last, or where one would be; a note of an older version has no key. */
export function runningSocket(dataDir: string): { path: string; key?: string } {
  try {
    const [path = "", key] = readFileSync(socketNote(dataDir), "utf8").split("\n");
    if (path) return { path, ...(key ? { key } : {}) };
  } catch {}
  // a pipe of that name does not exist
  return { path: socketPath(dataDir) };
}

/** The folder a service keeps its data in. */
export const serviceDir = (d: Dirs, id: string) => join(d.data, id);
