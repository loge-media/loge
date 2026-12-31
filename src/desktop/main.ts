// loge-desktop [start] [--no-browser]: start Loge in the background unless it runs, then open it in the browser.
// loge-desktop start --window: the same for Loge's own window (scripts/desktop/files/macos, windows): no browser, and on
// stdout one line of JSON with the addresses it shows.
// loge-desktop stop | restart | status: what they say. The start menu entry offers them, too. The window stops its own Loge
// only: stop --pid N --version V leaves another one alone.
// loge-desktop help | --help | -h: a short help.
// loge-desktop run: the background process itself, in the foreground (src/desktop/server.ts).
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { versions } from "../catalog.ts";
import { sleep } from "../http.ts";
import { onCallOff, outlive, updating } from "./calloff.ts";
import { ask, instanceHeld, ownLoge, type Status } from "./control.ts";
import { buildId, bundle, dirs, openDirs, runningSocket } from "./paths.ts";
import { runDesktop } from "./server.ts";
import { misplaced, notify, openBrowser } from "./system.ts";
import { announced, checking, PROVES_MS, proves, record, type Turn, takeTurn, waitingFor } from "./update/handover.ts";
import { files, type Journal, type Mode, read } from "./update/journal.ts";

/** A first start on Windows, with the virus scanner reading every file, takes a while. */
const START_MS = 90_000;
const STOP_MS = 40_000;
/** After a trial that failed: Loge stops, the old program and data are put back, and it starts. */
const BACK_MS = 120_000;

const HELP = `Usage: loge-desktop [start | restart] [--no-browser]
       loge-desktop stop | status | help

start      start Loge unless it runs, and open it in your browser; the same without a command
restart    stop Loge and start it again
stop       stop Loge and everything it has started
status     say whether Loge runs, and what it runs
help       show this text; the same as --help and -h

--no-browser    do not open a browser: print the address, which signs you in once, within a minute`;

/** Never Node's own error with its stack: whoever types this reads what is wrong, and where the help is. */
function misused(what: string): never {
  console.error(`${what}\n"loge-desktop --help" shows what there is.`);
  process.exit(2);
}

function parse() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        "no-browser": { type: "boolean", default: false },
        window: { type: "boolean", default: false },
        pid: { type: "string" },
        version: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    // its first sentence; the others are for programmers
    return misused((e as Error).message.split(". ")[0] as string);
  }
}
const { values, positionals } = parse();

const made = () => existsSync(dirs().data);
/** Read anew each time: on Windows the pipe has a new name at every start of Loge, which it notes in the data folder. */
const askLoge = <T>(method: "GET" | "POST", url: string) => {
  // no data folder, no Loge: "stop" and "status" (the uninstaller) must not make one
  if (!made()) return Promise.resolve(undefined);
  const s = runningSocket(openDirs().data);
  return ask<T>(s.path, method, url, s.key);
};
const status = () => askLoge<Status>("GET", "/status").catch(() => undefined);

/** Started from the menu there is no terminal to read an error in. */
function tell(message: string): void {
  console.error(message);
  if (!process.stderr.isTTY && !values.window) notify(message); // the window shows it itself
}

interface Child {
  ended: () => boolean;
  stop: () => void;
  pid?: number;
}
/** The Loge this launcher has started. */
let launched: Child | undefined;
/** The window has quit meanwhile (callOff). */
let calledOff = false;

function launch(): Child {
  if (calledOff) process.exit(0);
  const d = openDirs();
  mkdirSync(d.logs, { recursive: true, mode: 0o700 });
  const path = join(d.logs, "loge.log");
  try {
    if (statSync(path).size > 5 * 1024 * 1024) renameSync(path, `${path}.1`);
  } catch {}
  const out = openSync(path, "a", 0o600);
  const child = spawn(
    process.execPath,
    // trusts what the computer trusts, like the services: the panel asks the debrid account over the internet itself
    ["--disable-warning=ExperimentalWarning", "--use-system-ca", fileURLToPath(import.meta.url), "run"],
    { cwd: d.data, detached: true, windowsHide: true, stdio: ["ignore", out, out], env: process.env },
  );
  closeSync(out);
  let over = false;
  child.once("exit", () => {
    over = true;
  });
  child.once("error", () => {
    over = true;
  });
  child.unref();
  launched = { ended: () => over, stop: () => child.kill(), ...(child.pid ? { pid: child.pid } : {}) };
  return launched;
}

/** What Loge's own window shows; `open` signs in and, once Loge is set up, goes on to the player. */
export interface WindowStart {
  pid: number;
  open: string;
  home: string;
  watch: string;
  /** the player's address: its pages and the panel's bring the window's bar with them, others (Jellyfin's) do not */
  player: string;
  /** a file: when Loge has ended and it is there, the window takes it away and starts Loge again */
  reopen: string;
}

/**
 * The window quits before Loge is up: what this launcher has started ends, and it with it. When it has started none yet,
 * start() goes on until it would: the Loge of an earlier version that it is about to replace has to end all the same.
 */
async function callOff(): Promise<void> {
  calledOff = true;
  const child = launched;
  if (!child) return;
  child.stop();
  for (const end = Date.now() + STOP_MS; !child.ended() && Date.now() < end; ) await sleep(50);
  process.exit(0);
}

/** An update goes on without this launcher, and starts Loge again when it is done. */
function giveWay(turn: Turn, mode: Mode): number {
  // the window ends without stopping anything
  if (mode === "window") console.log(JSON.stringify({ update: turn }));
  else {
    const message = announced(turn);
    console.error(message);
    if (mode === "browser" && !process.stderr.isTTY) notify(message);
  }
  return 0;
}

async function start(browser: boolean, window = false): Promise<number> {
  const wrong = misplaced();
  if (wrong) {
    // no failure: Loge's window has a page of its own for it (files/splash.html)
    if (window) {
      console.log(JSON.stringify({ misplaced: true }));
      return 0;
    }
    tell(wrong);
    return 1;
  }
  let now = await status();
  // another package installed over a running Loge: the old one goes, its data stays
  if (now && now.state !== "stopping" && (now.version !== versions.loge || now.build !== buildId()))
    // the window reads the first line of the output as its answer
    await stop(window ? console.error : console.log);
  // quit a moment ago: it keeps the data folder until its services have ended
  else if (now?.state === "stopping") await gone(now.pid);
  now = await status();
  // no update begins for a window that is gone
  if (calledOff && !now) return 0;
  let child: ReturnType<typeof launch> | undefined;
  const mode: Mode = window ? "window" : browser ? "browser" : "background";
  const d = openDirs();
  // an incomplete install fails here, where somebody reads it
  const here = { dataDir: d.data, logs: d.logs, version: versions.loge, build: buildId(), mode, node: bundle().node };
  const turn = now ? undefined : takeTurn(here);
  if (turn && turn !== "trial") return giveWay(turn, mode);
  // the first start after an update: it has to work, or the version before it comes back
  const trial = turn ? record(here) : undefined;
  trial?.beat();
  const beats = trial && setInterval(() => trial.beat(child?.pid), 10_000);
  // Loge's window says what happens meanwhile: lines before its answer (files/macos, files/windows)
  const since = Date.now();
  const show =
    trial && window
      ? checking({
          version: versions.loge,
          from: read<Journal>(files(d.data).journal)?.from ?? "",
          since,
          until: since + START_MS + PROVES_MS + BACK_MS,
          print: (line) => console.log(line),
        })
      : undefined;
  show?.("Loge is starting");
  if (!now) {
    child = launch();
  }
  let url: string | undefined;
  let setupDone = false;
  for (const end = Date.now() + START_MS; Date.now() < end && !url; ) {
    const r = await askLoge<{ url: string; setupDone?: boolean }>("POST", "/open").catch(() => undefined);
    url = r?.url;
    setupDone = !!r?.setupDone;
    if (url) break;
    show?.("Loge is starting");
    // the one that was there a moment ago has been told to stop by somebody else
    if (!child && !(await status()) && !instanceHeld(openDirs().data)) child = launch();
    // "another Loge has it" also ends the child: the other one may be about to answer
    if (child?.ended() && !(await status())) {
      await sleep(1000);
      if (!(await status())) break;
    }
    await sleep(150);
  }
  if (trial) {
    trial.beat(child?.pid);
    const problem = url ? await proves({ status, seen: (s) => show?.(waitingFor(s)) }) : "Loge did not start";
    clearInterval(beats);
    // the window counts on until the way back is done (files/splash.html)
    if (problem) show?.(`It does not work here (${problem}). Loge goes back`);
    if (problem) await stop(console.error);
    const back = trial.finish(problem);
    if (back) return giveWay(back, mode);
    // the ticket in the address is good for a minute only
    url = (await askLoge<{ url: string }>("POST", "/open").catch(() => undefined))?.url;
  }
  if (!url) {
    tell(`Loge did not start. What happened is in ${join(openDirs().logs, "loge.log")}`);
    return 1;
  }
  // once Loge is set up, a start is for watching; before that, the wizard
  const open = setupDone ? `${url}&to=watch` : url;
  if (window) {
    const s = await status();
    if (!s?.player) return start(browser, window); // stopped by somebody else in this very moment
    const home = `${new URL(url).origin}/`;
    const w: WindowStart = {
      pid: s.pid,
      open,
      home,
      watch: `${home}open#to=watch`,
      player: `${s.player}/`,
      reopen: files(d.data).reopen,
    };
    console.log(JSON.stringify(w));
    return 0;
  }
  if (!browser) {
    // the ticket in it signs in; without a browser to hand it to, print the address for the person who asked
    console.log(open);
    return 0;
  }
  if (!openBrowser(open)) tell(`Loge is running. Open this address in your browser within a minute: ${open}`);
  return 0;
}

async function gone(pid: number): Promise<boolean> {
  for (const end = Date.now() + STOP_MS; Date.now() < end; ) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await sleep(100);
  }
  return false;
}

/** Stop the running Loge and wait until it and its services are gone; with `own`, only when it is that one. */
async function stop(
  say: (m: string) => void = console.log,
  own: { pid?: number; version?: string } = {},
): Promise<number> {
  let s = await status();
  // it holds the data folder, but its socket is not there yet: started this very moment
  for (let i = 0; i < 50 && !s && made() && instanceHeld(openDirs().data); i++) {
    await sleep(100);
    s = await status();
  }
  if (!s) {
    say("Loge is not running");
    return 0;
  }
  // a window of a version that did not work, closed only once the old one is back, leaves that one running
  if (!ownLoge(s, own)) {
    say("Another Loge runs by now, and goes on");
    return 0;
  }
  await askLoge("POST", "/stop");
  if (await gone(s.pid)) {
    say("Loge has stopped");
    return 0;
  }
  tell("Loge is still stopping");
  return 1;
}

async function main(): Promise<number> {
  if (values.help || positionals[0] === "help") {
    console.log(HELP);
    return 0;
  }
  if (process.getuid?.() === 0) {
    console.error("Loge Desktop runs as your own user, not as root");
    return 2;
  }
  const cmd = positionals[0] ?? "start";
  if (cmd === "run") return (await runDesktop()) ? -1 : 0;
  if (cmd === "start" && values.window) outlive(process.stdout, process.stderr);
  if (cmd === "start" && values.window && process.platform !== "win32")
    onCallOff(process.stdin, {
      updating: () => updating(dirs().data),
      stop: () => void callOff(),
    });
  if (cmd === "start") return start(!values["no-browser"] && !values.window, values.window);
  if (cmd === "stop") {
    const pid = values.pid ? Number(values.pid) : undefined;
    return stop(console.log, { ...(pid ? { pid } : {}), ...(values.version ? { version: values.version } : {}) });
  }
  if (cmd === "restart") return (await stop()) || start(!values["no-browser"]);
  if (cmd === "status") {
    const s = await status();
    console.log(s ? JSON.stringify(s, null, 2) : "Loge is not running");
    return s ? 0 : 3;
  }
  return misused(`Unknown command '${cmd}'`);
}

main().then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (e) => {
    tell(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
