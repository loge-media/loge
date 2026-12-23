// The part of an update on Linux that needs root: installs a package the signed release names, or the one before it. Runs
// through pkexec, which asks for the password (scripts/desktop/files/loge-desktop-root, io.github.loge-media.desktop.policy).
//
//   loge-desktop-root install <folder> <package>     the folder holds loge-desktop's manifest, its signature and the package
//   loge-desktop-root rollback
//
// It trusts nothing of the user it works for: everything is copied into a folder only root can open and checked there, with
// this package's own keys. So whoever may run it can install a newer release of Loge, and nothing else.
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

const out = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const field = (name: string) => new RegExp(`^${name}: (.+)$`, "m").exec(out("dpkg-query", ["-s", NAME]))?.[1] ?? "";
const plain = (v: string) => v.replace(/\+desktop\d+$/, "");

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

/** With apt, not dpkg: it brings what the new version needs besides, or changes nothing. */
function install(deb: string): void {
  // one that was cut short (the power) stands in the way of every other
  spawnSync("dpkg", ["--configure", "-a", "--force-confold"], { stdio: "ignore", env: APT });
  const r = spawnSync(
    "apt-get",
    [
      "install",
      "-y",
      "--reinstall",
      "--no-install-recommends",
      "--allow-downgrades",
      "-o",
      "DPkg::Lock::Timeout=120",
      deb,
    ],
    { encoding: "utf8", env: APT },
  );
  process.stderr.write(`${r.stdout}${r.stderr}`);
  if (r.status !== 0) {
    const line = r.stderr.split("\n").find((l) => l.startsWith("E:"));
    throw new Error(`apt could not install the package${line ? `: ${line.slice(2).trim()}` : ""}`);
  }
  if (field("Status") !== "install ok installed")
    throw new Error(`apt left the package behind as "${field("Status")}"`);
}

async function main([cmd, dir = "", file = ""]: string[]): Promise<void> {
  if (process.getuid?.() !== 0) throw new Error("this needs root");
  process.umask(0o022);
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  chmodSync(HOME, 0o700);
  for (const f of readdirSync(HOME)) if (f.startsWith("work-")) rmSync(join(HOME, f), { recursive: true, force: true });
  if (cmd === "rollback") {
    if (!existsSync(PREVIOUS)) throw new Error("there is no earlier version to go back to");
    install(PREVIOUS);
    return;
  }
  if (cmd !== "install" || !dir.startsWith("/") || !file || file.includes("/"))
    throw new Error("usage: loge-desktop-root install <folder> <package> | rollback");
  const { keys } = JSON.parse(readFileSync(new URL("../../../update.json", import.meta.url), "utf8")) as Source;
  const work = mkdtempSync(join(HOME, "work-"));
  try {
    take(join(dir, MANIFEST), join(work, MANIFEST), 1024 * 1024);
    take(join(dir, SIGNATURE), join(work, SIGNATURE), 4096);
    const signed = readRelease(readFileSync(join(work, MANIFEST)), readFileSync(join(work, SIGNATURE), "utf8"), keys);
    const pkg = signed.package("linux-x64");
    const before = field("Version");
    // the way back is made from what is installed
    if (field("Status") !== "install ok installed")
      throw new Error("the installed Loge is not whole; install it again");
    if (!pkg || pkg.file !== file) throw new Error("the signed release does not name this package");
    if (compare(signed.release.version, plain(before)) <= 0)
      throw new Error(`${signed.release.version} is not newer than the installed ${plain(before)}`);
    const deb = join(work, "new.deb");
    take(join(dir, file), deb, pkg.size);
    if (!(await intact(deb, pkg))) throw new Error("the package is not the one its release was signed for");
    const says = (f: string) => out("dpkg-deb", ["-f", deb, f]).trim();
    if (says("Package") !== NAME || plain(says("Version")) !== signed.release.version)
      throw new Error("the package is not the one its release names");
    renameSync(repack(work), PREVIOUS);
    try {
      install(deb);
    } catch (e) {
      if (field("Version") !== before || field("Status") !== "install ok installed") install(PREVIOUS);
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
