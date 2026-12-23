// The update itself, as a process of its own: replaces the program while no Loge runs, starts the new version, and puts the
// old program and data back when that one does not prove itself. It runs from <data>/updates/tool, a copy of Node and of
// this folder (handover.ts), because nothing of the program may be in use while it is replaced.
//
//   node src/desktop/update/tool.ts <data folder>
//
// The journal says what to do, so the same call goes on with an update that was cut short.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireInstance, ask, type Instance, instanceHeld, type Status } from "../control.ts";
import { intact } from "./download.ts";
import { advance, ended, files, type Journal, type Mode, read, remove, type Trial, updatesDir } from "./journal.ts";
import * as program from "./program.ts";
import { compare, type Package, readRelease, type Source } from "./release.ts";
import { dataSize, freeSpace, restoreSnapshot, takeSnapshot } from "./snapshot.ts";

export interface Timing {
  /** for the launcher, the window and Loge to end */
  goneMs: number;
  /** for the new launcher's first sign of life */
  signMs: number;
  /** between two signs of life */
  beatMs: number;
  /** for the whole first start */
  trialMs: number;
  pollMs: number;
}
export const TIMING: Timing = {
  goneMs: 90_000,
  signMs: 180_000,
  beatMs: 120_000,
  trialMs: 1_200_000,
  pollMs: 500,
};

/** What the tests replace. */
export interface Parts {
  swapIn: typeof program.swapIn;
  swapBack: typeof program.swapBack;
  /** the answer turns true when the program could not even start */
  start: (j: Journal, mode: Mode) => () => boolean;
  atLogin: (j: Journal, on: boolean) => void;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

async function gone(pids: number[], ms: number, pollMs: number): Promise<boolean> {
  for (const end = Date.now() + ms; pids.some(alive); await sleep(pollMs)) if (Date.now() > end) return false;
  return true;
}

export function startProgram(j: Journal, mode: Mode): () => boolean {
  const { cmd, args } = program.starter(j.program, mode, process.env.LOGE_DESKTOP_DATA);
  const child = spawn(cmd, args, { detached: true, windowsHide: mode !== "window", stdio: "ignore" });
  let failed = false;
  child.once("error", () => {
    failed = true;
  });
  child.once("exit", (code) => {
    failed = !!code;
  });
  child.unref();
  return () => failed;
}

/** Windows cannot swap in one step: should the power fail in between, the next sign-in goes on with it. */
function atLogin(j: Journal, on: boolean): void {
  if (process.platform !== "win32") return;
  const reg = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  const key = ["HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce", "/v", "LogeUpdate"];
  if (!on) {
    program.run(reg, ["delete", ...key, "/f"]);
    return;
  }
  const data = resolve(j.logs, "..");
  const command = `"${process.execPath}" "${fileURLToPath(import.meta.url)}" "${data}"`;
  program.run(reg, ["add", ...key, "/t", "REG_SZ", "/d", command, "/f"]);
}

/** Runs the update in the journal to one of its ends. */
export async function perform(
  dataDir: string,
  source: Source,
  o: { parts?: Partial<Parts>; timing?: Partial<Timing>; log?: (m: string) => void } = {},
): Promise<Journal | undefined> {
  const f = files(dataDir);
  const t = { ...TIMING, ...o.timing };
  const log = o.log ?? (() => {});
  const does: Parts = {
    swapIn: program.swapIn,
    swapBack: program.swapBack,
    start: startProgram,
    atLogin,
    ...o.parts,
  };
  const only = acquireInstance(f.dir);
  if (!only) return undefined; // another one is at it
  let lock: Instance | undefined;
  let dead = () => false;
  let j = read<Journal>(f.journal);
  const to = (phase: Journal["phase"], reason?: string) => {
    j = advance(dataDir, j as Journal, phase, reason);
    log(`${j.kind} ${j.from} -> ${j.to}: ${phase}${reason ? ` (${reason})` : ""}`);
    return j;
  };
  /** Nobody else in the data folder and the program from here on. */
  const alone = async (pids: number[]) => {
    if (!(await gone(pids, t.goneMs, t.pollMs))) throw new Error("Loge's window did not close");
    for (const end = Date.now() + t.goneMs; !lock; ) {
      lock = acquireInstance(dataDir);
      if (lock) return;
      if (Date.now() > end) throw new Error("another Loge is running");
      await sleep(t.pollMs);
    }
  };
  const reopen = (mode: Mode) => {
    lock?.release();
    lock = undefined;
    return does.start(j as Journal, mode);
  };

  /** The new program out, the old one and the data from before in; until it worked, the journal says so. */
  const back = async (reason?: string) => {
    if (!j) return;
    if (j.phase !== "reverting") to("reverting", reason);
    does.atLogin(j, true);
    const trial = read<Trial>(f.trial);
    await stopLoge(dataDir, trial, t, log);
    await alone([...j.wait, ...(trial?.wait ?? [])]);
    does.swapBack(j);
    // no copy: the swap was cut short before the new version ran, and the data is as it was
    if (existsSync(f.snapshot)) restoreSnapshot(dataDir, f.snapshot, join(f.dir, "replaced"));
    remove(f.trial, f.approved);
    to("reverted");
    does.atLogin(j, false);
    reopen(j.mode);
  };

  try {
    if (!j || ended(j)) return j;
    log(`${j.kind} ${j.from} -> ${j.to}: at "${j.phase}"`);
    if (j.kind === "back" || j.phase === "reverting" || j.phase === "swapping") {
      await back(j.phase === "swapping" ? "it was cut short" : undefined);
      return j;
    }
    if (j.phase === "preparing") {
      try {
        await alone(j.wait);
        const pkg = await checked(dataDir, source, j).catch((e: Error) => {
          // of no use any more: the next check loads it anew
          remove(f.offer, ...(j?.staged ? [j.staged] : []));
          throw e;
        });
        // a new version may change its files beyond what the old one reads
        const need = dataSize(dataDir) + 200e6;
        if (freeSpace(f.dir) < need)
          throw new Error(`there is not enough room on the disk: ${Math.ceil(need / 1e6)} MB are needed`);
        const fresh = `${f.snapshot}.new`;
        await takeSnapshot(dataDir, fresh);
        // from here on the way back leads to this version, no longer to the one before it
        remove(f.snapshot, j.previous, j.failed, join(f.dir, "replaced"), f.trial);
        renameSync(fresh, f.snapshot);
        to("swapping");
        does.atLogin(j, true);
        does.swapIn(j, f.offer, pkg);
      } catch (e) {
        const { message } = e as Error;
        log(message);
        if ((j as Journal).phase === "swapping") {
          does.swapBack(j);
          does.atLogin(j, false);
        }
        // the data is as it was
        remove(f.snapshot, `${f.snapshot}.new`, f.approved);
        to("aborted", message);
        // not while the old window or another Loge is still there
        if (lock) reopen(j.mode);
        return j;
      }
      remove(f.approved);
      to("swapped");
      dead = reopen(j.mode);
    } else if (!instanceHeld(dataDir) && !read<Trial>(f.trial)) dead = reopen(j.mode);

    const problem = await watch(f.trial, j, t, dead);
    if (problem) await back(problem);
    else {
      to("confirmed");
      does.atLogin(j, false);
      remove(f.trial, f.offer);
    }
    return j;
  } finally {
    lock?.release();
    only.release();
  }
}

/** The release is asked about once more, right before it is installed: signature, version, hash. */
async function checked(dataDir: string, source: Source, j: Journal): Promise<Package> {
  const f = files(dataDir);
  const signed = readRelease(readFileSync(f.manifest), readFileSync(f.signature, "utf8"), source.keys);
  const pkg = signed.package(j.target);
  if (signed.release.version !== j.to || compare(j.to, j.from) <= 0 || !pkg)
    throw new Error("the downloaded release is not the one that was agreed to");
  if (!(await intact(join(f.offer, pkg.file), pkg))) throw new Error("the downloaded package was changed or is gone");
  if (j.program.kind !== "deb" && (!j.staged || program.stagedVersion(j.program.kind, j.staged) !== j.to))
    throw new Error("the unpacked new version is gone or not whole");
  return pkg;
}

/** Undefined once the new version has proved itself, otherwise what is wrong with it. */
async function watch(path: string, j: Journal, t: Timing, dead: () => boolean): Promise<string | undefined> {
  const since = Date.now();
  for (let seen = since, last = ""; ; await sleep(t.pollMs)) {
    const trial = read<Trial>(path);
    if (trial?.version === j.to) {
      if (trial.state === "ok") return undefined;
      if (trial.state === "failed") return trial.reason ?? "it did not start";
      if (trial.at !== last) {
        last = trial.at;
        seen = Date.now();
      }
    }
    if (!last && dead()) return "it did not start";
    if (Date.now() - seen > (last ? t.beatMs : t.signMs)) return last ? "it stopped answering" : "it did not start";
    if (Date.now() - since > t.trialMs) return "it was not ready in time";
  }
}

/** Ends the new version's Loge, in order when it still listens. */
async function stopLoge(dataDir: string, trial: Trial | undefined, t: Timing, log: (m: string) => void) {
  if (!instanceHeld(dataDir)) return;
  let pid = trial?.pid;
  try {
    const [path = "", key] = readFileSync(join(dataDir, "control"), "utf8").split("\n");
    pid = (await ask<Status>(path, "GET", "/status", key))?.pid ?? pid;
    await ask(path, "POST", "/stop", key);
  } catch {}
  for (const end = Date.now() + t.goneMs; instanceHeld(dataDir) && Date.now() < end; ) await sleep(t.pollMs);
  if (!instanceHeld(dataDir) || !pid) return;
  log(`Loge (pid ${pid}) does not end, killing it`);
  if (process.platform === "win32") program.run("taskkill", ["/T", "/F", "/PID", String(pid)]);
  else
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataDir = resolve(process.argv[2] ?? "");
  const logs = join(dataDir, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const log = (m: string) =>
    appendFileSync(join(logs, "update.log"), `${new Date().toISOString()} ${m}\n`, { mode: 0o600 });
  // the bundle's list of keys, copied with this file: the installed program's word, not the download's
  const source = read<Source>(fileURLToPath(new URL("../../../update.json", import.meta.url)));
  process.chdir(updatesDir(dataDir));
  if (!source) log("no update.json: nothing is done");
  else
    perform(dataDir, source, { log }).then(
      () => process.exit(0),
      (e: Error) => {
        log(`failed: ${e.stack ?? e.message}`);
        process.exit(1);
      },
    );
}
