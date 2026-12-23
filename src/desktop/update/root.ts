// The part of an update on Linux that needs root: installs a package the signed release names, or the one before it. Runs
// through pkexec, which asks for the password (scripts/desktop/files/loge-desktop-root, io.github.loge-media.desktop.policy).
//
//   loge-desktop-root install <folder> <package>     the folder holds loge-desktop's manifest, its signature and the package
//   loge-desktop-root rollback <version>
//
// It trusts nothing of the user it works for: everything is copied into a folder only root can open and checked there, with
// this package's own keys. So whoever may run it can install a newer release of Loge, and nothing else. What other packages
// have left unfinished stays as it is: that is for whoever began it.
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { intact } from "./download.ts";
import { compare, MANIFEST, readRelease, SIGNATURE, type Source } from "./release.ts";

const NAME = "loge-desktop";
const HOME = "/var/lib/loge-desktop";
const PREVIOUS = join(HOME, "previous.deb");
/** the one before that: still wanted when the next version does not work */
const OLDER = join(HOME, "older.deb");

const out = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const field = (name: string) => new RegExp(`^${name}: (.+)$`, "m").exec(out("dpkg-query", ["-s", NAME]))?.[1] ?? "";
const plain = (v: string) => v.replace(/\+desktop\d+$/, "");
const whole = () => field("Status") === "install ok installed";
const says = (deb: string, f: string) => out("dpkg-deb", ["-f", deb, f]).trim();

/** A regular file of the user's, no link, copied up to `max` bytes. */
export function take(from: string, to: string, max: number): void {
  const fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > max) throw new Error(`${from} is not the file it should be`);
    const copy = openSync(to, "wx", 0o600);
    try {
      const buf = Buffer.alloc(1024 * 1024);
      for (let all = 0; ; ) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (!n) break;
        all += n;
        if (all > max) throw new Error(`${from} is larger than it should be`);
        writeSync(copy, buf, 0, n);
      }
    } finally {
      closeSync(copy);
    }
  } finally {
    closeSync(fd);
  }
}

/** The installed package as a file again, for the way back: dpkg keeps none. */
function repack(work: string): string {
  const tree = join(work, "tree");
  mkdirSync(join(tree, "DEBIAN"), { recursive: true, mode: 0o755 });
  const list = out("dpkg", ["-L", NAME])
    .split("\n")
    .filter((p) => p && p !== "/.");
  writeFileSync(join(work, "list"), list.map((p) => `.${p}`).join("\n"));
  // tar keeps links, modes and owners, and takes folders without what others put into them
  execFileSync("tar", ["-C", "/", "--no-recursion", "-cf", join(work, "tree.tar"), "-T", join(work, "list")]);
  execFileSync("tar", ["-C", tree, "-xpf", join(work, "tree.tar")]);
  rmSync(join(work, "tree.tar"));
  const control = out("dpkg-query", ["-s", NAME]).replace(/^(Status|Conffiles|Config-Version):.*\n(?: .*\n)*/gm, "");
  writeFileSync(join(tree, "DEBIAN", "control"), `${control.trimEnd()}\n`);
  for (const s of ["preinst", "postinst", "prerm", "postrm", "md5sums"]) {
    const info = `/var/lib/dpkg/info/${NAME}.${s}`;
    if (!existsSync(info)) continue;
    writeFileSync(join(tree, "DEBIAN", s), readFileSync(info));
    chmodSync(join(tree, "DEBIAN", s), s === "md5sums" ? 0o644 : 0o755);
  }
  const deb = join(work, "previous.deb");
  // little compression: it lies here for some days, and the user waits
  execFileSync("dpkg-deb", ["-Zzstd", "-z1", "--build", tree, deb], { stdio: "pipe" });
  rmSync(tree, { recursive: true });
  return deb;
}

const APT = { PATH: process.env.PATH, DEBIAN_FRONTEND: "noninteractive", LC_ALL: "C.UTF-8" };

/** Packages of others that dpkg has not finished with, or is at right now. */
function unfinished(): string[] {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: dpkg-query's own
  return out("dpkg-query", ["-W", "-f", "${db:Status-Abbrev}\t${binary:Package}\n"])
    .split("\n")
    .filter((l) => /^(.[HUFWt]|..R)/.test(l))
    .map((l) => l.split("\t")[1] ?? "")
    .filter((p) => p.split(":")[0] !== NAME);
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function run(cmd: string, args: string[]): { ok: boolean; err: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", env: APT });
  process.stderr.write(`${r.stdout}${r.stderr}`);
  return { ok: r.status === 0, err: r.stderr ?? "" };
}

/** Brings what the package needs besides, or changes nothing. */
function apt(deb: string): void {
  const r = run("apt-get", [
    "install",
    "-y",
    "--reinstall",
    "--no-install-recommends",
    "--no-remove",
    "--allow-downgrades",
    "-o",
    "DPkg::Lock::Timeout=120",
    deb,
  ]);
  const line = r.err.split("\n").find((l) => l.startsWith("E:"));
  if (!r.ok) throw new Error(`apt could not install the package${line ? `: ${line.slice(2).trim()}` : ""}`);
}

/** This one package and no other. */
function dpkg(deb: string): void {
  for (let n = 0; ; n++) {
    const r = run("dpkg", ["--install", deb]);
    if (r.ok) return;
    if (n >= 60 || !/lock/.test(r.err)) throw new Error("dpkg could not install the package");
    pause(2000);
  }
}

/**
 * `back`: the version that ran here before, for which nothing new is needed. That one goes in also while other packages are
 * unfinished, by dpkg alone, for apt would finish them, too.
 */
function install(deb: string, back = false): void {
  let others = unfinished();
  // somebody may be installing something this very moment
  for (let n = 0; others.length && n < 30; n++) {
    pause(2000);
    others = unfinished();
  }
  if (others.length && !back)
    throw new Error(`other software on this computer is not completely installed (${others.join(", ")})`);
  if (others.length) dpkg(deb);
  else {
    // Loge's own that was cut short stands in apt's way
    if (!whole()) run("dpkg", ["--configure", NAME]);
    try {
      apt(deb);
    } catch (e) {
      if (!back) throw e;
      dpkg(deb);
    }
  }
  if (!whole()) throw new Error(`the package was left behind as "${field("Status")}"`);
}

/** Drops the newest kept package: it is the installed one, or of no use. */
function pop(): void {
  rmSync(PREVIOUS, { force: true });
  if (existsSync(OLDER)) renameSync(OLDER, PREVIOUS);
}

async function main([cmd, dir = "", file = ""]: string[]): Promise<void> {
  if (process.getuid?.() !== 0) throw new Error("this needs root");
  process.umask(0o022);
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  chmodSync(HOME, 0o700);
  for (const f of readdirSync(HOME)) if (f.startsWith("work-")) rmSync(join(HOME, f), { recursive: true, force: true });
  // cut short between keeping a package and replacing it, or after a way back
  if (!existsSync(PREVIOUS)) pop();
  if (existsSync(PREVIOUS) && whole() && says(PREVIOUS, "Version") === field("Version")) pop();
  if (cmd === "rollback") {
    if (!existsSync(PREVIOUS) || plain(says(PREVIOUS, "Version")) !== dir)
      throw new Error(`there is no package of ${dir} to go back to`);
    install(PREVIOUS, true);
    pop();
    return;
  }
  if (cmd !== "install" || !dir.startsWith("/") || !file || file.includes("/"))
    throw new Error("usage: loge-desktop-root install <folder> <package> | rollback <version>");
  const { keys } = JSON.parse(readFileSync(new URL("../../../update.json", import.meta.url), "utf8")) as Source;
  const work = mkdtempSync(join(HOME, "work-"));
  try {
    take(join(dir, MANIFEST), join(work, MANIFEST), 1024 * 1024);
    take(join(dir, SIGNATURE), join(work, SIGNATURE), 4096);
    const signed = readRelease(readFileSync(join(work, MANIFEST)), readFileSync(join(work, SIGNATURE), "utf8"), keys);
    const pkg = signed.package("linux-x64");
    const before = field("Version");
    // the way back is made from what is installed
    if (!whole()) throw new Error("the installed Loge is not whole; install it again");
    if (!pkg || pkg.file !== file) throw new Error("the signed release does not name this package");
    if (compare(signed.release.version, plain(before)) <= 0)
      throw new Error(`${signed.release.version} is not newer than the installed ${plain(before)}`);
    const deb = join(work, "new.deb");
    take(join(dir, file), deb, pkg.size);
    if (!(await intact(deb, pkg))) throw new Error("the package is not the one its release was signed for");
    if (says(deb, "Package") !== NAME || plain(says(deb, "Version")) !== signed.release.version)
      throw new Error("the package is not the one its release names");
    const mine = repack(work);
    if (existsSync(PREVIOUS)) renameSync(PREVIOUS, OLDER);
    renameSync(mine, PREVIOUS);
    try {
      install(deb);
    } catch (e) {
      if (field("Version") !== before || !whole()) install(PREVIOUS, true);
      pop();
      throw e;
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
