// What the launcher needs from the desktop around it, on Linux, macOS and Windows.
import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const mac = process.platform === "darwin";
const win = process.platform === "win32";

/** Open an address in the default browser; false when that failed. */
export function openBrowser(url: string): boolean {
  const [cmd, ...args] = win
    ? // the shell's own way: it hands the address over as it is, # and & included
      [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", url]
    : [mac ? "/usr/bin/open" : "xdg-open", url];
  const r = spawnSync(cmd as string, args, { stdio: "ignore", timeout: 15_000 });
  return !r.error && !r.status;
}

/** For whoever started Loge from a menu, where there is no terminal to read an error in. */
export function notify(message: string): void {
  // Windows: the menu starts the window, which shows what went wrong itself; only a terminal starts this
  if (win) return;
  // the message as an argument, never as part of the script
  const script =
    'on run argv\ndisplay dialog (item 1 of argv) with title "Loge" buttons {"OK"} giving up after 60\nend run';
  if (mac) spawnSync("/usr/bin/osascript", ["-e", script, message], { stdio: "ignore", timeout: 70_000 });
  else spawnSync("notify-send", ["--app-name=Loge", "Loge", message], { stdio: "ignore" });
}

/**
 * An app started by Finder has no LANG, and Node would take it for American. "de_LI" becomes "de-LI", and "en_US@rg=lizzzz",
 * American English in Liechtenstein, "en-LI".
 */
export function macLocale(text: string): string | undefined {
  const [tag = "", more = ""] = text.trim().split("@");
  const region = /rg=([a-z]{2})zzzz/i.exec(more)?.[1];
  try {
    return new Intl.Locale(tag.replaceAll("_", "-"), region ? { region: region.toUpperCase() } : {}).toString();
  } catch {
    return undefined;
  }
}

/** The user's language and time zone. */
export function userLocale(): Intl.ResolvedDateTimeFormatOptions {
  const own = Intl.DateTimeFormat().resolvedOptions();
  if (!mac) return own;
  const r = spawnSync("/usr/bin/defaults", ["read", "-g", "AppleLocale"], { encoding: "utf8", timeout: 5000 });
  return { ...own, locale: macLocale(r.stdout ?? "") ?? own.locale };
}

function onReadOnlyDisk(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EROFS";
  }
}

/**
 * Why Loge must not run from where it is. macOS runs a downloaded app that was not moved from a temporary copy, and one on
 * a disk image from the image: the background process would lose its files when either goes away. An app on another disk
 * is fine; an image cannot be written to.
 */
export function misplaced(
  path = fileURLToPath(import.meta.url),
  darwin = mac,
  readOnly = onReadOnlyDisk,
): string | undefined {
  if (darwin && (path.includes("/AppTranslocation/") || (path.startsWith("/Volumes/") && readOnly(path))))
    return "Move Loge to the Applications folder first, then open it there.";
  return undefined;
}
