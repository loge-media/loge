// The update itself, as a process of its own: replaces the program while no Loge runs, starts the new version, and puts the
// old program and data back when that one does not prove itself. It runs from <data>/updates/tool, a copy of Node and of
// this folder (handover.ts), because nothing of the program may be in use while it is replaced.
//
//   node src/desktop/update/tool.ts <data folder>
//
// The journal says what to do, so the same call goes on with an update that was cut short.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireInstance, ask, type Instance, instanceHeld, type Status } from "../control.ts";
import { intact } from "./download.ts";
import {
  advance,
  aside,
  clear,
  confirm,
  ended,
  files,
  type Journal,
  type Mode,
  REPLACED,
  read,
  remove,
  type Trial,
  updatesDir,
  vacant,
  write,
} from "./journal.ts";
import { cannotAsk } from "./polkit.ts";
import * as program from "./program.ts";
import { compare, type Package, readRelease, type Source } from "./release.ts";
import { complete, dataSize, freeSpace, restoreSnapshot, sizeOf, takeSnapshot } from "./snapshot.ts";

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
  stage: typeof program.stage;
  unchanged: typeof program.unchanged;
  swapIn: typeof program.swapIn;
  swapBack: typeof program.swapBack;
  /** the answer turns true when the program could not even start */
  start: (j: Journal, mode: Mode) => () => boolean;
  atLogin: (j: Journal, on: boolean) => void;
  /** to the user, while no Loge is there to show it */
  say: (message: string) => void;
  /** Linux: why nobody could be asked for the password now (polkit.ts) */
  asks: (j: Journal) => string | undefined;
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
  // 1 is what adopts a process whose parent was killed, and never ends
  const ours = pids.filter((p) => p > 1);
  for (const end = Date.now() + ms; ours.some(alive); await sleep(pollMs)) if (Date.now() > end) return false;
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

/** How long the tool's dialog stays; a start within this time with the same refusal shows no second one (#70). */
export const SAY_MS = 300_000;

/** macOS only: on Linux it is the user who closes the password dialog, and Windows has no such refusal. */
function say(message: string): void {
  if (process.platform !== "darwin") return;
  // the message as an argument, never as part of the script
  const script = `on run argv\ndisplay dialog (item 1 of argv) with title "Loge" buttons {"OK"} giving up after ${SAY_MS / 1000}\nend run`;
  // not waited for: the next start must find this process gone
  spawn("/usr/bin/osascript", ["-e", script, message], { detached: true, stdio: "ignore" }).unref();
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
    stage: program.stage,
    unchanged: program.unchanged,
    swapIn: program.swapIn,
    swapBack: program.swapBack,
    start: startProgram,
    atLogin,
    say,
    asks: (j) => (j.program.kind === "deb" ? cannotAsk() : undefined),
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
  /**
   * A refusal of macOS, told once: not again while the dialog for it may still be open. By the refusal, not the words
   * around it: after a swap that was cut short, the next start says "does not work here" for the same refusal.
   */
  const refused = (e: unknown, what: string) => {
    if (!(e instanceof program.NotAllowed) || !j || j.kind !== "update" || j.mode === "background") return;
    const last = read<{ refusal: string; at: number }>(f.said);
    const now = Date.now();
    if (last?.refusal === e.message && now - last.at >= 0 && now - last.at < SAY_MS) return log("told already");
    does.say(`${what} ${e.message} Then open Loge again.`);
    // only once it was said: a tool that ended before would leave it untold for minutes
    write(f.said, { refusal: e.message, at: now });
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
    if (!lock) {
      const trial = read<Trial>(f.trial);
      await stopLoge(dataDir, trial, t, log);
      // A window that stays does not keep the old version away: another process can have its number by now, and every later
      // start would wait for that one again. Where an open window does hold the program (Windows), the swap itself says so.
      if (!(await gone([...j.wait, ...(trial?.wait ?? [])], t.goneMs, t.pollMs))) log("Loge's window did not close");
      // Waited for once: when the swap is refused now, the next try does not wait for the same numbers again (#87).
      if (j.wait.length) {
        j = { ...j, wait: [] };
        write(f.journal, j);
      }
      if (trial?.wait.length) write(f.trial, { ...trial, wait: [] });
      await alone([]);
    }
    try {
      does.swapBack(j);
    } catch (e) {
      // The new version does not work and the old one may not come back: nothing opens until the user allows it. Not for a way
      // back they chose: there the version that works stays, and says so itself.
      refused(e, `Loge ${j.to} does not work here.`);
      throw e;
    }
    // no copy: the swap was cut short before the new version ran, and the data is as it was
    if (existsSync(j.snapshot)) restoreSnapshot(dataDir, j.snapshot, aside(j));
    remove(f.trial, f.approved);
    to("reverted");
    // the way was gone; one that leads further back, from before an update that failed, stays
    if (j.kind === "back") remove(f.way);
    // it did not work here: tried again only when the user loads it again
    else clear(f.offer);
    does.atLogin(j, false);
    reopen(j.mode);
  };

  /**
   * Linux: pkexec without anybody to ask for the password ends at once. Found out here, before anything is copied: the
   * running Loge asked before it ended (updater.ts), but an update for the next start runs later, maybe in another session.
   */
  const asked = (j: Journal) => {
    const no = does.asks(j);
    if (no) throw new Error(no);
  };

  /** Nothing was changed: the version that was there goes on, with its own way back. */
  const giveUp = (reason: string) => {
    if (!j) return;
    log(reason);
    remove(f.approved);
    to("aborted", reason);
    does.atLogin(j, false);
    // not while the old window or another Loge is still there
    if (lock) reopen(j.mode);
  };

  /** Back because the user wants it. The version they have works: when it cannot be replaced, it stays. */
  const wanted = async () => {
    if (!j) return;
    try {
      if (j.phase === "preparing") {
        await alone(j.wait);
        // nothing was changed yet: given up as it is, whatever the package's state says
        const no = does.asks(j);
        if (no) return giveUp(no);
        if (!complete(j.snapshot)) throw new Error("the data from before the update is gone");
      }
      await back();
    } catch (e) {
      // half replaced, or the data is on its way: the next start goes on with it
      if (ended(j) || !does.unchanged(j)) throw e;
      giveUp((e as Error).message);
    }
  };

  try {
    if (!j || ended(j)) return j;
    log(`${j.kind} ${j.from} -> ${j.to}: at "${j.phase}"`);
    if (j.kind === "back") {
      await wanted();
      return j;
    }
    if (j.phase === "reverting" || j.phase === "swapping") {
      await back(j.phase === "swapping" ? "it was cut short" : undefined);
      return j;
    }
    if (j.phase === "preparing") {
      try {
        await alone(j.wait);
        asked(j);
        const pkg = await checked(dataDir, source, j).catch((e: Error) => {
          // of no use any more: the next check loads it anew
          clear(f.offer);
          throw e;
        });
        // An earlier try from this same version may have left something; the way back that is still open has other names.
        // "Replaced" goes with the copy of the data: an old one would pass for a return that is done.
        j = {
          ...j,
          staged: vacant(j.staged),
          previous: vacant(j.previous),
          failed: vacant(j.failed),
          snapshot: vacant(j.snapshot, REPLACED),
        };
        remove(f.trial);
        const work = dirname(j.staged);
        // a new version may change its files beyond what the old one reads
        room(f.dir, dataSize(dataDir) + 200e6 + (work.startsWith(f.dir) ? programSize(j) : 0));
        if (!work.startsWith(f.dir)) room(dirname(work), programSize(j));
        // unpacked only now, from the file whose hash was just compared: nothing that lay around becomes the program
        does.stage(j.program, join(f.offer, pkg.file), j.to, j.staged);
        if (j.program.kind !== "deb" && program.stagedVersion(j.program.kind, j.staged) !== j.to)
          throw new Error("the package does not hold the version its release names");
        await takeSnapshot(dataDir, j.snapshot);
        to("swapping");
        does.atLogin(j, true);
        does.swapIn(j, f.offer, pkg);
      } catch (e) {
        const { message } = e as Error;
        if ((j as Journal).phase === "swapping") {
          log(message);
          try {
            does.swapBack(j);
          } catch (refusal) {
            // half replaced: the journal stays at "swapping", and the next allowed start puts the old one back (#71)
            refused(refusal, `Loge ${j.to} could not be installed, and Loge ${j.from} could not be put back yet.`);
            throw refusal;
          }
        }
        // the data is as it was
        clear(j.snapshot, j.staged);
        giveUp(message);
        return j;
      }
      remove(f.approved);
      to("swapped");
      dead = reopen(j.mode);
    } else if (!instanceHeld(dataDir) && !read<Trial>(f.trial)) dead = reopen(j.mode);

    const problem = await watch(f.trial, j, t, dead);
    if (problem) await back(problem);
    else {
      j = confirm(dataDir, j);
      log(`${j.kind} ${j.from} -> ${j.to}: confirmed`);
      does.atLogin(j, false);
    }
    return j;
  } finally {
    // Not at one of the ends: a start right after this one goes on at once, instead of waiting for this tool (#70).
    const now = read<Journal>(f.journal);
    if (now && !ended(now)) write(f.journal, { ...now, left: new Date().toISOString() });
    lock?.release();
    only.release();
  }
}

const programSize = (j: Journal) => (j.program.kind === "deb" ? 0 : 1.2 * sizeOf(j.program.path));
function room(dir: string, need: number): void {
  if (freeSpace(dir) < need)
    throw new Error(`there is not enough room on the disk: ${Math.ceil(need / 1e6)} MB are needed`);
}

/** The release is asked about once more, right before it is installed: signature, version, hash. */
async function checked(dataDir: string, source: Source, j: Journal): Promise<Package> {
  const f = files(dataDir);
  const signed = readRelease(readFileSync(f.manifest), readFileSync(f.signature, "utf8"), source.keys);
  const pkg = signed.package(j.target);
  if (signed.release.version !== j.to || compare(j.to, j.from) <= 0 || !pkg)
    throw new Error("the downloaded release is not the one that was agreed to");
  if (!(await intact(join(f.offer, pkg.file), pkg))) throw new Error("the downloaded package was changed or is gone");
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
