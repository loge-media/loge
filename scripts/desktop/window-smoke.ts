// Loge Desktop's window, closed and opened again: the real Loge.exe or the Mac's Loge, with a stand-in for Loge behind it that
// takes two seconds to end. CI runs it on both systems; it works in a temporary folder. FOLDER has the compiled window:
//
//   Windows  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\desktop\windows-programs.ps1 -Out FOLDER -Libraries
//   macOS    clang -O2 -Wall -Werror -fobjc-arc -framework Cocoa -framework WebKit -o FOLDER/Loge scripts/desktop/files/macos/Loge.m
//   then     node scripts/desktop/window-smoke.ts FOLDER
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const programs = process.argv[2];
const mac = process.platform === "darwin";
if ((process.platform !== "win32" && !mac) || !programs) {
  console.error("usage, on Windows or macOS: node scripts/desktop/window-smoke.ts FOLDER (with the compiled window)");
  process.exit(2);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * In the place of src/desktop/main.ts: notes what the window asks for, and answers as Loge does. A start and an end last as
 * long as the scene's file for it is there, not a number of seconds: a runner may take ten of them for one look at a window.
 */
const LOGE = `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const data = process.env.LOGE_DESKTOP_DATA;
const at = (f) => join(data, f);
const note = (w) => appendFileSync(at("log"), w + "\\n");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** two minutes at most: nothing may stay when the test itself is gone */
const held = async (f, ms, each = () => {}) => {
  for (let i = 0; i * ms < 120_000 && existsSync(at(f)) && each(i) !== false; i++) await wait(ms);
};
if (process.argv[2] === "start") {
  note("start");
  if (existsSync(at("update"))) {
    rmSync(at("update"));
    console.log(JSON.stringify({ update: { version: "0.0.1", back: true } }));
    process.exit(0);
  }
  // five minutes at most, too
  const loge = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300_000)"], { detached: true, stdio: "ignore" });
  loge.unref();
  writeFileSync(at("pid"), String(loge.pid));
  // a start that takes its time, and that the Mac's window can call off; the check of a new version cannot be called off
  if (existsSync(at("slow"))) {
    let off = false;
    process.stdin.on("error", () => {}).on("data", (d) => { off ||= String(d).includes("quit"); });
    await held("slow", 50, () => !off);
    if (off) {
      note("called off");
      process.exit(1);
    }
  }
  if (existsSync(at("check"))) {
    process.stdout.on("error", () => {});
    // its first line comes when the test says so
    await held("silent", 50);
    await held("check", 500, (i) => {
      const waits = i < 6 ? "Jellyfin is starting" : "Everything runs";
      const progress = { version: "0.0.2", from: "0.0.1", elapsedMs: i * 500, leftMs: 600_000, waits };
      console.log(JSON.stringify({ progress }));
    });
  }
  const home = process.env.LOGE_TEST_PAGE;
  console.log(JSON.stringify({ pid: loge.pid, open: home, home, watch: home, player: home + "player/", reopen: at("reopen") }));
  // it listens no more
  process.stdin.destroy();
} else {
  note("stop");
  await held("clicking", 50);
  await wait(existsSync(at("quick")) ? 300 : 2000);
  await held("long", 50);
  try { process.kill(Number(readFileSync(at("pid"), "utf8"))); } catch {}
  note("stopped");
}
`;

const work = mkdtempSync(join(tmpdir(), "loge-window-"));
/** the installed program, and in it what the window finds Loge by */
const root = join(work, mac ? "Loge.app" : "Loge");
const inside = mac ? join(root, "Contents", "Resources") : root;
mkdirSync(join(inside, "app", "src", "desktop"), { recursive: true });
mkdirSync(join(inside, "runtime"));
copyFileSync(process.execPath, join(inside, "runtime", mac ? "node" : "node.exe"));
writeFileSync(join(inside, "app", "package.json"), '{ "type": "module" }\n');
writeFileSync(join(inside, "app", "src", "desktop", "main.ts"), LOGE);
/** how often a window has gone to Loge's page */
let visits = 0;
/** every address that was asked for; a scene that looks for one puts its own number behind it */
const seen = new Set<string>();
/** what the window's own page has said, in order */
let states: string[] = [];
const page = createServer((req, res) => {
  const url = req.url ?? "";
  const [path, n] = url.split("?");
  seen.add(url);
  if (url === "/") visits++;
  if (url.startsWith("/state/")) states.push(url.slice(7));
  // a page of Loge that goes on to one that never comes, and then to another. When that one never was asked for, it all
  // begins again: the page itself cannot look, WebKit sends nothing for a page that is about to go
  if (path === "/twice" || (path === "/second" && !seen.has(`/held?${n}`)))
    return res.end(`<!doctype html><script>
      const to = (where, then) => setTimeout(() => { location.href = where + "?${n}"; then?.(); }, 300);
      onload = () => to("/held", () => to("/second"));
    </script>`);
  if (path === "/second") return res.end(`<!doctype html><script>setTimeout(() => fetch("/stays?${n}"), 700)</script>`);
  // never answered: the page that asks for it goes on loading
  if (path !== "/held") res.end("<!doctype html><title>Loge</title>");
}).listen(0, "127.0.0.1");
await new Promise((r) => page.once("listening", r));
const home = `http://127.0.0.1:${(page.address() as AddressInfo).port}/`;

/** The window's own page, which tells this test what it says; with `held`, an address never answered, it never has loaded. */
function splash(held = "") {
  const html = readFileSync(new URL("files/splash.html", import.meta.url), "utf8");
  const more = `<script>new Image().src = "${home}state/" + s.state;</script>${held && `<script src="${home}${held}"></script>`}`;
  const open = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "");
  if (open === html || !html.includes("</body>")) throw new Error("splash.html is not as this test knows it");
  writeFileSync(join(inside, "splash.html"), open.replace("</body>", `${more}</body>`));
}

/** What a scene does with a window; `pid` is the window's process. */
interface System {
  /** a double click while none is open */
  open(env: Record<string, string>): Promise<number>;
  /** a double click while one is open or closing: it must not become a second one */
  again(env: Record<string, string>): Promise<void>;
  /** ends it: the Dock's "Quit" on the Mac */
  close(pid: number): void;
  /** the button in the window's corner */
  cross(pid: number): void;
  shown(pid: number): boolean;
  running(pid: number): boolean;
  kill(): void;
  /** the session ends (macOS) */
  leave?(): void;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(what: string, ok: () => boolean, ms = 20_000) {
  for (const end = Date.now() + ms; !ok(); await sleep(50)) if (Date.now() > end) throw new Error(what);
}

const powershell = (script: string) =>
  execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" }).trim();
const started: ChildProcess[] = [];
function exe(env: Record<string, string>, ...args: string[]): ChildProcess {
  const p = spawn(join(root, "Loge.exe"), args, { env: { ...process.env, ...env }, stdio: "ignore" });
  started.push(p);
  return p;
}
const over = (p: ChildProcess) => p.exitCode !== null || p.signalCode !== null;

function windows(): System {
  for (const f of readdirSync(programs as string))
    copyFileSync(join(programs as string, f), f === "loge-helper.exe" ? join(root, "runtime", f) : join(root, f));
  writeFileSync(join(root, "version"), "0.0.2\n");
  return {
    open: async (env) => exe(env).pid as number,
    again: async (env) => {
      const p = exe(env);
      await until("the second Loge.exe stays", () => over(p));
    },
    // WM_CLOSE, as from the cross in the corner
    close: (pid) => void execFileSync("taskkill", ["/PID", String(pid)], { stdio: "ignore" }),
    cross: (pid) => void execFileSync("taskkill", ["/PID", String(pid)], { stdio: "ignore" }),
    shown: (pid) =>
      !["", "0"].includes(powershell(`(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).MainWindowHandle`)),
    running: (pid) => started.some((p) => p.pid === pid && !over(p)),
    kill: () => {
      for (const p of started) if (!over(p)) p.kill();
    },
  };
}
/** What Windows tells a window when the user signs out or the computer shuts down. */
const signOut = (p: number) =>
  void powershell(`Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class W {
  delegate bool Each(IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr w, uint m, IntPtr a, IntPtr b);
  public static void End(uint pid) {
    EnumWindows(delegate (IntPtr w, IntPtr l) {
      uint p; GetWindowThreadProcessId(w, out p);
      StringBuilder s = new StringBuilder(100); GetWindowText(w, s, 100);
      if (p == pid && s.ToString() == "Loge") { SendMessage(w, 0x11, IntPtr.Zero, IntPtr.Zero); SendMessage(w, 0x16, (IntPtr)1, IntPtr.Zero); }
      return true;
    }, IntPtr.Zero);
  }
}
"@
[W]::End(${p})`);

/**
 * In the Mac's app itself, put there by dyld: what a program outside may not do without a permission. "cross" presses the
 * red button; "leave" is a logout as an app sees one, the notice and then a quit with a reason. Both come from the run loop
 * and not in a block of the main queue, as a click and an event of the system do: what waits in such a block hears nothing.
 */
const INSIDE = `
#import <Cocoa/Cocoa.h>
@interface LogeInside : NSObject
@end
@implementation LogeInside
+ (void)told:(NSNotification *)n {
  [self performSelector:@selector(act:) withObject:n.object afterDelay:0 inModes:@[ NSRunLoopCommonModes ]];
}
+ (void)act:(NSString *)what {
  if ([what isEqual:@"cross"])
    for (NSWindow *w in NSApp.windows)
      if (w.visible && (w.styleMask & NSWindowStyleMaskClosable)) return [w performClose:nil];
  if (![what isEqual:@"leave"]) return;
  [NSWorkspace.sharedWorkspace.notificationCenter postNotificationName:NSWorkspaceWillPowerOffNotification object:NSWorkspace.sharedWorkspace];
  NSAppleEventDescriptor *me = [NSAppleEventDescriptor descriptorWithProcessIdentifier:getpid()];
  NSAppleEventDescriptor *quit = [NSAppleEventDescriptor appleEventWithEventClass:kCoreEventClass
                                                                          eventID:kAEQuitApplication
                                                                 targetDescriptor:me
                                                                         returnID:kAutoGenerateReturnID
                                                                    transactionID:kAnyTransactionID];
  [quit setAttributeDescriptor:[NSAppleEventDescriptor descriptorWithEnumCode:'rlgo'] forKeyword:'why?'];
  NSError *e;
  if (![quit sendEventWithOptions:NSAppleEventSendNoReply timeout:5 error:&e]) NSLog(@"leave: %@", e);
}
@end
__attribute__((constructor)) static void inside(void) {
  // not in what the app starts
  unsetenv("DYLD_INSERT_LIBRARIES");
  if (![NSBundle.mainBundle.bundleIdentifier isEqual:@"test.loge.window"]) return;
  [NSDistributedNotificationCenter.defaultCenter addObserver:LogeInside.class
                                                    selector:@selector(told:)
                                                        name:@"test.loge.window"
                                                      object:nil
                                          suspensionBehavior:NSNotificationSuspensionBehaviorDeliverImmediately];
}
`;
/**
 * Quits an app as the Dock does ("quit PID"), looks whether it has a window on the screen ("shown PID"), and tells the
 * library above what to do ("tell WHAT").
 */
const HAND = `
#import <Cocoa/Cocoa.h>
int main(int argc, char **argv) {
  @autoreleasepool {
    if (!strcmp(argv[1], "tell")) {
      [NSDistributedNotificationCenter.defaultCenter postNotificationName:@"test.loge.window" object:@(argv[2]) userInfo:nil deliverImmediately:YES];
      return 0;
    }
    pid_t pid = atoi(argv[2]);
    if (!strcmp(argv[1], "quit")) return ![[NSRunningApplication runningApplicationWithProcessIdentifier:pid] terminate];
    NSArray *all = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID));
    for (NSDictionary *w in all)
      if ([w[(id)kCGWindowOwnerPID] intValue] == pid && [w[(id)kCGWindowLayer] intValue] == 0) return 0;
    return 1;
  }
}
`;
function macos(): System {
  mkdirSync(join(root, "Contents", "MacOS"));
  copyFileSync(join(programs as string, "Loge"), join(root, "Contents", "MacOS", "Loge"));
  const entries = {
    CFBundleExecutable: "Loge",
    CFBundleIdentifier: "test.loge.window",
    CFBundleName: "Loge",
    CFBundlePackageType: "APPL",
  };
  const plist = Object.entries({ ...entries, CFBundleShortVersionString: "0.0.2" }).map(
    ([k, v]) => `<key>${k}</key><string>${v}</string>`,
  );
  // as scripts/desktop/build.ts: the page is on this computer
  const local = "<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>";
  writeFileSync(
    join(root, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${plist.join("")}${local}</dict></plist>`,
  );
  const hand = join(work, "hand");
  writeFileSync(`${hand}.m`, HAND);
  execFileSync("clang", ["-fobjc-arc", "-framework", "Cocoa", "-o", hand, `${hand}.m`], { stdio: "inherit" });
  const inside = join(work, "inside.dylib");
  writeFileSync(join(work, "inside.m"), INSIDE);
  const library = ["-dynamiclib", "-fobjc-arc", "-framework", "Cocoa", "-o", inside, join(work, "inside.m")];
  execFileSync("clang", library, { stdio: "inherit" });
  const pids = () =>
    (spawnSync("pgrep", ["-f", `${root}/Contents/MacOS/Loge`], { encoding: "utf8" }).stdout ?? "")
      .split("\n")
      .filter(Boolean)
      .map(Number);
  const open = (env: Record<string, string>) =>
    void execFileSync("open", [...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]), root], {
      stdio: "inherit",
    });
  return {
    open: async (env) => {
      open({ ...env, DYLD_INSERT_LIBRARIES: inside });
      await until("the app does not start", () => pids().length > 0);
      return pids()[0] as number;
    },
    again: async (env) => {
      open(env);
      await sleep(200);
      if (pids().length > 1) throw new Error("a second app runs");
    },
    close: (pid) => void execFileSync(hand, ["quit", String(pid)]),
    cross: () => void execFileSync(hand, ["tell", "cross"]),
    leave: () => void execFileSync(hand, ["tell", "leave"]),
    shown: (pid) => spawnSync(hand, ["shown", String(pid)]).status === 0,
    running: alive,
    kill: () => {
      for (const p of pids()) process.kill(p, "SIGKILL");
    },
  };
}
const system = mac ? macos() : windows();

let failed = 0;
let scenes = 0;
/** One try with a data folder of its own. */
async function scene(what: string, run: (s: ReturnType<typeof stage>) => Promise<void>) {
  const s = stage(join(work, `data-${++scenes}`));
  states = [];
  splash();
  try {
    await run(s);
    console.log(`ok      ${what}`);
  } catch (e) {
    failed++;
    console.log(`FAILED  ${what}: ${(e as Error).message}\n        asked of Loge: ${s.log().join(", ")}`);
  }
  system.kill();
  for (const f of ["slow", "silent", "check", "clicking", "long"]) s.over(f);
  // on the Mac no job ends the stand-in with its window
  try {
    process.kill(Number(readFileSync(join(s.data, "pid"), "utf8")));
  } catch {}
}
function stage(data: string) {
  mkdirSync(data);
  const env = { LOGE_DESKTOP_DATA: data, LOGE_TEST_PAGE: home };
  const log = () =>
    existsSync(join(data, "log")) ? readFileSync(join(data, "log"), "utf8").split("\n").filter(Boolean) : [];
  const s = {
    data,
    env,
    log,
    open: () => system.open(env),
    again: () => system.again(env),
    /** what the stand-in does as long as `file` is there is over */
    over: (file: string) => rmSync(join(data, file), { force: true }),
    /** Loge.exe --quit, the installer's */
    quit: () => exe(env, "--quit"),
    asked: async (want: string[], ms = 20_000) => {
      await until("", () => log().length >= want.length, ms).catch(() => {});
      if (log().join() !== want.join()) throw new Error(`expected ${want.join(", ")}`);
    },
    shown: (pid: number) => until("its window is not shown", () => system.shown(pid)),
    hidden: (pid: number) => until("its window stays", () => !system.shown(pid)),
    gone: (pid: number) => until("the window's process still runs", () => !system.running(pid)),
    /** A window with its page up. */
    up: async () => {
      const pid = await s.open();
      await s.asked(["start"], 60_000);
      await s.shown(pid);
      await sleep(1500);
      return pid;
    },
  };
  return s;
}
const ONCE = ["start", "stop", "stopped"];

await scene("closed: Loge ends, and the window with it", async (s) => {
  const w = await s.up();
  system.close(w);
  await s.gone(w);
  await s.asked(ONCE);
});

await scene("closed and opened again at once, twice: ends in order, then opens once", async (s) => {
  const w = await s.up();
  writeFileSync(join(s.data, "clicking"), "");
  system.close(w);
  await sleep(300);
  await s.again();
  await s.again();
  s.over("clicking");
  await s.asked([...ONCE, "start"]);
  await s.shown(w);
  await sleep(3000);
  await s.asked([...ONCE, "start"]);
  // the second time is like the first, and nothing of it is left over
  system.close(w);
  await s.gone(w);
  await s.asked([...ONCE, ...ONCE]);
});

await scene("opened again while an update takes over: the window goes, as before", async (s) => {
  writeFileSync(join(s.data, "update"), "");
  const w = await s.open();
  await s.asked(["start"], 60_000);
  await s.again();
  await s.gone(w);
  await sleep(1000);
  await s.asked(["start"]);
});

await scene("Loge answers before the window's own page has loaded: the window goes to Loge's page", async (s) => {
  const held = `held?${scenes}`;
  splash(held);
  writeFileSync(join(s.data, "slow"), "");
  const before = visits;
  const w = await s.open();
  await until("its own page does not load", () => seen.has(`/${held}`), 60_000);
  s.over("slow");
  await until("it does not go to Loge's page", () => visits > before);
  await sleep(700);
  if (states.includes("failed")) throw new Error("it says that the page does not answer");
  system.close(w);
  await s.gone(w);
  await s.asked(ONCE);
});

await scene("a page gives way to another while it loads: the window stays with that one", async (s) => {
  const n = scenes;
  s.env.LOGE_TEST_PAGE = `${home}twice?${n}`;
  const w = await s.open();
  await until("the first page does not load", () => seen.has(`/held?${n}`), 60_000);
  await until("the other page is not there", () => seen.has(`/stays?${n}`));
  if (states.includes("failed")) throw new Error("it says that the page does not answer");
  system.close(w);
  await s.gone(w);
  await s.asked(ONCE);
});

await scene("Loge's page does not answer: the window says so, and stays with it", async (s) => {
  const nobody = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => nobody.once("listening", r));
  s.env.LOGE_TEST_PAGE = `http://127.0.0.1:${(nobody.address() as AddressInfo).port}/`;
  await new Promise((r) => nobody.close(r));
  const w = await s.open();
  await until("it does not say so", () => states.includes("failed"));
  await sleep(1000);
  if (states.filter((t) => t === "failed").length !== 1 || states.at(-1) !== "failed")
    throw new Error(`it said ${states.join(", ")}`);
  system.close(w);
  await s.gone(w);
  await s.asked(ONCE);
});

for (const [when, file] of [
  ["while it starts", "slow"],
  ["while a new version is checked", "check"],
] as const) {
  await scene(`closed ${when} and opened again: the same window, and one start`, async (s) => {
    writeFileSync(join(s.data, file), "");
    const w = await s.open();
    await s.asked(["start"], 60_000);
    await s.shown(w);
    await sleep(700);
    system.cross(w);
    await s.hidden(w);
    // long enough for a window that would go to be gone
    await sleep(700);
    if (!system.running(w)) throw new Error("it has ended");
    await s.again();
    await s.shown(w);
    const before = visits;
    s.over(file);
    await until("it does not go to Loge's page", () => visits > before);
    await sleep(700);
    await s.asked(["start"]);
    if (!system.shown(w)) throw new Error("its window went when the start was over");
    system.cross(w);
    await s.gone(w);
    await s.asked(ONCE);
  });

  await scene(`closed ${when} and left: it ends when the start is over, and nothing stays`, async (s) => {
    writeFileSync(join(s.data, file), "");
    const w = await s.open();
    await s.asked(["start"], 60_000);
    await s.shown(w);
    await sleep(700);
    system.cross(w);
    await s.hidden(w);
    await s.asked(["start"]);
    s.over(file);
    await s.gone(w);
    await s.asked(ONCE);
  });

  await scene(`closed ${when}, opened again just after that: ends in order, then opens once`, async (s) => {
    writeFileSync(join(s.data, file), "");
    const w = await s.open();
    await s.asked(["start"], 60_000);
    await s.shown(w);
    await sleep(700);
    system.cross(w);
    await s.hidden(w);
    writeFileSync(join(s.data, "clicking"), "");
    s.over(file);
    await s.asked(["start", "stop"]);
    const before = visits;
    await s.again();
    s.over("clicking");
    await until("it does not go to Loge's page", () => visits > before);
    await s.shown(w);
    await s.asked([...ONCE, "start"]);
    system.cross(w);
    await s.gone(w);
    await s.asked([...ONCE, ...ONCE]);
  });
}

if (mac) {
  await scene("a logout while the window is hidden and Loge starts: called off, and gone", async (s) => {
    writeFileSync(join(s.data, "slow"), "");
    const w = await s.open();
    await s.asked(["start"], 60_000);
    await s.shown(w);
    await sleep(700);
    system.cross(w);
    await s.hidden(w);
    system.leave?.();
    await s.gone(w);
    await s.asked(["start", "called off", "stop", "stopped"]);
  });

  await scene(
    "a logout before the first word of the check: it waits for that word, and not for the check",
    async (s) => {
      writeFileSync(join(s.data, "check"), "");
      writeFileSync(join(s.data, "silent"), "");
      const w = await s.open();
      await s.asked(["start"], 60_000);
      await s.shown(w);
      await sleep(700);
      system.leave?.();
      await s.hidden(w);
      await sleep(500);
      if (!system.running(w)) throw new Error("it went before that word");
      rmSync(join(s.data, "silent"));
      await until("it waits for the check", () => !system.running(w), 2500);
      await s.asked(["start"]);
    },
  );

  for (const first of ["the window is hidden", "Loge was quit"])
    await scene(`a logout after ${first} while a new version is checked: it does not wait for that`, async (s) => {
      writeFileSync(join(s.data, "check"), "");
      const w = await s.open();
      await s.asked(["start"], 60_000);
      await s.shown(w);
      await sleep(700);
      if (first === "Loge was quit") system.close(w);
      else system.cross(w);
      await s.hidden(w);
      system.leave?.();
      await until("it waits for the check", () => !system.running(w), 2500);
      await s.asked(["start"]);
    });
}

if (!mac) {
  await scene(
    "the update page closed and opened again: nothing starts, the update needs this process gone",
    async (s) => {
      writeFileSync(join(s.data, "update"), "");
      // it has to end before the page goes by itself, after 2.5 seconds
      writeFileSync(join(s.data, "quick"), "");
      const w = await s.open();
      await s.asked(["start"], 60_000);
      await sleep(800);
      writeFileSync(join(s.data, "clicking"), "");
      system.close(w);
      await s.again();
      s.over("clicking");
      await s.gone(w);
      await sleep(1000);
      await s.asked(ONCE);
    },
  );

  await scene("the installer after that double click: nothing opens again", async (s) => {
    const w = await s.up();
    writeFileSync(join(s.data, "clicking"), "");
    system.close(w);
    await sleep(300);
    await s.again();
    const quit = s.quit();
    s.over("clicking");
    await until("--quit does not end", () => over(quit), 60_000);
    if (quit.exitCode !== 0) throw new Error(`--quit: exit code ${quit.exitCode}`);
    await s.gone(w);
    await sleep(2000);
    // --quit looks for a Loge without a window, too
    await s.asked([...ONCE, "stop", "stopped"]);
  });

  await scene("a double click while the installer closes Loge: nothing opens again", async (s) => {
    const w = await s.up();
    writeFileSync(join(s.data, "clicking"), "");
    const quit = s.quit();
    await s.asked(["start", "stop"]);
    await s.again();
    s.over("clicking");
    await until("--quit does not end", () => over(quit), 60_000);
    await s.gone(w);
    await sleep(2000);
    await s.asked([...ONCE, "stop", "stopped"]);
  });

  await scene("signing out after that double click: nothing opens again", async (s) => {
    // it has to end after PowerShell is there to sign out
    writeFileSync(join(s.data, "long"), "");
    const w = await s.up();
    system.close(w);
    await sleep(300);
    await s.again();
    signOut(w);
    await s.gone(w);
    await sleep(1000);
    if (s.log().filter((l) => l === "start").length !== 1) throw new Error("it was started again");
  });
}

page.close();
await sleep(1000);
try {
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
} catch (e) {
  console.log(`left behind: ${work} (${(e as Error).message})`);
}
process.exit(failed ? 1 : 0);
