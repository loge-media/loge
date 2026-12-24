// The installed program: how it was installed, whether Loge may replace it by itself, how a checked package becomes the new
// program, and the swap with its way back. Nothing here turns off or works around what the system checks.
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { clear, eject, type Journal, type Mode, type Program, remove, vacant } from "./journal.ts";
import type { Package, Target } from "./release.ts";

export interface Install extends Program {
  target: Target;
  /** why Loge cannot replace it by itself; the user can, with the package */
  cannot?: string;
}

const BUNDLE_ID = "io.github.loge-media.desktop";
export const ROOT_HELPER = "/opt/loge-desktop/loge-desktop-root";
/** What the Windows installer puts into its folder. Anything else in there is not Loge's to move. */
const WINDOWS_FILES = new Set([
  "app",
  "runtime",
  "licenses",
  "Loge.exe",
  "Loge.exe.config",
  "loge-desktop.cmd",
  "splash.html",
  "version",
  "Microsoft.Web.WebView2.Core.dll",
  "Microsoft.Web.WebView2.WinForms.dll",
  "WebView2Loader.dll",
  "Uninstall.exe",
]);
const UNINSTALL = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Loge";

interface Ran {
  ok: boolean;
  status: number | null;
  out: string;
  err: string;
}
export function run(cmd: string, args: string[], timeout = 60_000, env?: NodeJS.ProcessEnv): Ran {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  const err = r.error ? r.error.message : (r.stderr ?? "").trim();
  return { ok: r.status === 0, status: r.status, out: r.stdout ?? "", err };
}

const writable = (path: string) => {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};
const inside = (path: string, dir: string) => `${resolve(path)}${sep}`.startsWith(`${resolve(dir)}${sep}`);

/** `bundle`: the folder with app/ and runtime/. */
export function installed(bundle: string, target: Target, dataDir: string): Install {
  if (target === "linux-x64") {
    const p: Install = { kind: "deb", path: bundle, target };
    if (bundle !== "/opt/loge-desktop" || !run("dpkg-query", ["-W", "loge-desktop"]).ok)
      return { ...p, cannot: "This Loge was not installed from its .deb package." };
    if (!existsSync("/usr/bin/pkexec"))
      return {
        ...p,
        cannot: "This computer has no pkexec, which would ask for your password. Install the package yourself.",
      };
    return p;
  }
  if (target === "macos-arm64") {
    const app = dirname(dirname(bundle));
    const p: Install = { kind: "app", path: app, target };
    if (!bundle.endsWith(".app/Contents/Resources")) return { ...p, cannot: "This Loge does not run from its app." };
    if (!writable(dirname(app)) || !writable(app))
      return {
        ...p,
        cannot: `Your account may not change ${dirname(app)}. Somebody who may has to replace Loge there.`,
      };
    return p;
  }
  const p: Install = { kind: "folder", path: bundle, target };
  if (!existsSync(join(bundle, "Uninstall.exe")))
    return { ...p, cannot: "This Loge was not installed by its installer." };
  if (inside(dataDir, bundle))
    return { ...p, cannot: "Loge's data is in its program folder. Install the package yourself." };
  const other = readdirSync(bundle).find((f) => !WINDOWS_FILES.has(f));
  if (other) return { ...p, cannot: `There is something else in Loge's program folder (${other}).` };
  if (!writable(dirname(bundle))) return { ...p, cannot: `Your account may not change ${dirname(bundle)}.` };
  return p;
}

/**
 * Where the old and the new program lie next to the installed one: on the same disk, for the swap is a rename. In the data
 * folder when that is there, too.
 */
export function workDir(program: Program, own: string): string {
  mkdirSync(own, { recursive: true, mode: 0o700 });
  if (program.kind === "deb" || statSync(own).dev === statSync(dirname(program.path)).dev) return own;
  return join(dirname(program.path), `.${basename(program.path)}-update`);
}

// ------------------------------------------------------------------ from the package to the new program

/** The Team ID of a Mac app that is signed with a Developer ID; undefined for one that is signed ad hoc. */
function team(app: string): string | undefined {
  const id = /^TeamIdentifier=(\S+)$/m.exec(run("/usr/bin/codesign", ["-dv", app]).err)?.[1];
  return id && id !== "not" ? id : undefined;
}

function stageApp(dmg: string, version: string, to: string, app: string): void {
  const mount = `${to}.image`;
  // left by a try that was cut short
  eject(mount);
  mkdirSync(mount, { recursive: true, mode: 0o700 });
  const a = run(
    "/usr/bin/hdiutil",
    ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, dmg],
    300_000,
  );
  if (!a.ok) throw new Error(`the disk image does not open: ${a.err}`);
  try {
    const next = join(mount, "Loge.app");
    const plist = (key: string) =>
      run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", join(next, "Contents", "Info.plist")]).out.trim();
    if (plist("CFBundleIdentifier") !== BUNDLE_ID || plist("CFBundleShortVersionString") !== version)
      throw new Error("the disk image does not hold the app its release names");
    const c = run("/usr/bin/ditto", [next, to], 600_000);
    if (!c.ok) throw new Error(`the app could not be copied: ${c.err}`);
  } finally {
    eject(mount);
  }
  const must = team(app);
  const rule = must ? [`-R=anchor apple generic and certificate leaf[subject.OU] = "${must}"`] : [];
  const v = run("/usr/bin/codesign", ["--verify", "--deep", "--strict", ...rule, to], 300_000);
  if (!v.ok) throw new Error(`the app's signature is not right: ${v.err.split("\n")[0]}`);
}

/** The signer of a Windows program, when Windows finds its signature valid. */
function publisher(path: string): string | undefined {
  const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script =
    "$s = Get-AuthenticodeSignature -LiteralPath $env:LOGE_FILE; if ($s.Status -eq 'Valid') { $s.SignerCertificate.Subject }";
  const r = run(ps, ["-NoProfile", "-NonInteractive", "-Command", script], 60_000, { LOGE_FILE: path });
  return r.out.trim() || undefined;
}

function stageFolder(setup: string, version: string, to: string, folder: string): void {
  const must = publisher(join(folder, "Loge.exe"));
  if (must && publisher(setup) !== must) throw new Error("the installer is not signed by the publisher of this Loge");
  // "/D=" takes the rest of the line as it is, spaces included, and must not be quoted
  const r = spawnSync(setup, ["/S", "/EXTRACT", `/D=${to}`], {
    timeout: 900_000,
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
  if (r.error || r.status !== 0) throw new Error(`the installer ended with ${r.error?.message ?? r.status}`);
  const missing = [...WINDOWS_FILES].filter((f) => !existsSync(join(to, f)));
  if (missing.length) throw new Error(`the installer left out ${missing.join(", ")}`);
  if (readFileSync(join(to, "version"), "utf8").trim() !== version)
    throw new Error("the installer does not hold the version its release names");
}

/**
 * Unpacks the new program to `to` and checks it; where the system's package manager unpacks, only what the package says it
 * is. The package's hash was compared with the signed manifest's right before (tool.ts).
 */
export function stage(i: Program, pkg: string, version: string, to: string): void {
  if (i.kind === "deb") {
    const f = (name: string) => run("dpkg-deb", ["-f", pkg, name]).out.trim();
    if (f("Package") !== "loge-desktop" || f("Architecture") !== "amd64" || debVersion(f("Version")) !== version)
      throw new Error("the package is not the one its release names");
    return;
  }
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  remove(to);
  if (i.kind === "app") stageApp(pkg, version, to, i.path);
  else stageFolder(pkg, version, to, i.path);
}

/** Loge's version of a package's: "1.2.0-beta.1+desktop1" → "1.2.0-beta.1". */
export const debVersion = (v: string) => v.replace(/\+desktop\d+$/, "");

/** The version the unpacked program says it is. */
export function stagedVersion(kind: Program["kind"], staged: string): string | undefined {
  try {
    const app = kind === "app" ? join(staged, "Contents", "Resources", "app") : join(staged, "app");
    return (JSON.parse(readFileSync(join(app, "versions.json"), "utf8")) as { loge?: string }).loge;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ the swap

/** Rejected by the user or by the rules of this computer; nothing was changed. */
export class NotAllowed extends Error {}

const MAC_REFUSED =
  "macOS did not let Loge replace its app. Allow it in System Settings → Privacy & Security → App Management, or replace the app yourself.";

const wait = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Windows lets go of a folder a moment after the last program in it has ended; a virus scanner takes longer. */
function move(from: string, to: string, tries = process.platform === "win32" ? 120 : 1): void {
  for (let n = 1; ; n++)
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      if (code === "EPERM" && process.platform === "darwin") throw new NotAllowed(MAC_REFUSED);
      if (n >= tries || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw e;
      wait(500);
    }
}

/**
 * Two apps change places in one step (macOS), by the copy of Contents/MacOS/Loge next to the tool. With two renames the app
 * would be missing between them, and after a power cut just then nobody would be there to bring it back. False: not
 * possible here (a disk of another kind), and nothing was changed.
 */
export function exchange(a: string, b: string): boolean {
  const hand = fileURLToPath(new URL("../../../Loge", import.meta.url));
  if (!existsSync(hand)) return false;
  const r = run(hand, ["exchange", a, b]);
  if (r.status === 77) throw new NotAllowed(MAC_REFUSED);
  return r.ok;
}

function asRoot(...args: string[]): void {
  const r = run("/usr/bin/pkexec", ["--disable-internal-agent", ROOT_HELPER, ...args], 1_800_000);
  if (r.ok) return;
  // pkexec's own: 126 the password dialog was closed, 127 not authorised or nobody there to ask
  if (r.status === 126 || r.status === 127) throw new NotAllowed("It was not allowed: this needs your password.");
  throw new Error(r.err.split("\n").filter(Boolean).pop() ?? `the installation ended with ${r.status}`);
}

/** Windows' list of installed programs, when it is about this folder. */
function register(program: Program, version: string): void {
  const reg = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  const where = /InstallLocation\s+REG_SZ\s+(.+)/.exec(
    run(reg, ["query", UNINSTALL, "/v", "InstallLocation"]).out,
  )?.[1];
  if (where?.trim().toLowerCase() === program.path.toLowerCase())
    run(reg, ["add", UNINSTALL, "/v", "DisplayVersion", "/t", "REG_SZ", "/d", version, "/f"]);
}

export function swapIn(j: Journal, offer: string, pkg: Package, both = exchange): void {
  if (j.program.kind === "deb") {
    asRoot("install", offer, pkg.file);
    return;
  }
  mkdirSync(dirname(j.previous), { recursive: true, mode: 0o700 });
  if (j.program.kind === "app" && both(j.program.path, j.staged)) {
    move(j.staged, j.previous);
    return;
  }
  move(j.program.path, j.previous);
  try {
    move(j.staged, j.program.path);
  } catch (e) {
    move(j.previous, j.program.path);
    throw e;
  }
  if (j.program.kind === "folder") register(j.program, j.to);
}

/** The version of the installed package; undefined when dpkg was cut short, and not all of its files are that version's. */
function debInstalled(): string | undefined {
  const now = run("dpkg-query", ["-s", "loge-desktop"]).out;
  if (!/^Status: install ok installed$/m.test(now)) return undefined;
  return debVersion(/^Version: (.+)$/m.exec(now)?.[1] ?? "");
}

/** The old app is in its place again; the new one may still lie where the old one was. */
const isBack = (j: Journal) => j.program.kind === "app" && stagedVersion("app", j.program.path) === j.from;

/** Whether the new program is still in its place, whole: the way back has not begun. */
export function unchanged(j: Journal): boolean {
  if (j.program.kind === "deb") return debInstalled() === j.to;
  if (isBack(j)) return false;
  return existsSync(j.previous) && existsSync(j.program.path);
}

/** The old program back in its place; does nothing when it is there already. */
export function swapBack(j: Journal, both = exchange): void {
  if (j.program.kind === "deb") {
    if (debInstalled() !== j.from) asRoot("rollback", j.from);
    return;
  }
  // From where the old program is back, nothing may fail any more: the data has to follow it, at once or at the next start.
  if (isBack(j)) {
    // cut short right after the exchange: what lies there is the new one
    clear(j.failed, j.previous);
    return;
  }
  // cut short on the way in, right after the exchange
  const old = !existsSync(j.previous) && stagedVersion(j.program.kind, j.staged) === j.from ? j.staged : j.previous;
  if (!existsSync(old)) return;
  if (j.program.kind === "app" && existsSync(j.program.path) && both(j.program.path, old)) {
    clear(old, j.failed);
    return;
  }
  const failed = vacant(j.failed);
  if (existsSync(j.program.path)) {
    move(j.program.path, failed);
    try {
      move(old, j.program.path);
    } catch (e) {
      move(failed, j.program.path);
      throw e;
    }
  } else move(old, j.program.path);
  clear(failed);
  if (j.program.kind === "folder") register(j.program, j.from);
}

// ------------------------------------------------------------------ starting the program that is in place

/** Command and arguments that start the installed Loge the way it is to come back. */
export function starter(program: Program, mode: Mode, dataEnv: string | undefined): { cmd: string; args: string[] } {
  if (program.kind === "app") {
    if (mode === "window") {
      const env = dataEnv ? ["--env", `LOGE_DESKTOP_DATA=${dataEnv}`] : [];
      return { cmd: "/usr/bin/open", args: ["-n", ...env, program.path] };
    }
    return { cmd: join(program.path, "Contents", "MacOS", "Loge"), args: startArgs(mode) };
  }
  if (program.kind === "folder") {
    if (mode === "window") return { cmd: join(program.path, "Loge.exe"), args: [] };
    const main = join(program.path, "app", "src", "desktop", "main.ts");
    return {
      cmd: join(program.path, "runtime", "node.exe"),
      args: ["--disable-warning=ExperimentalWarning", main, ...startArgs(mode)],
    };
  }
  return { cmd: join(program.path, "loge-desktop"), args: startArgs(mode) };
}
const startArgs = (mode: Mode) => ["start", ...(mode === "browser" ? [] : ["--no-browser"])];
