// The top bar as the window's own (Loge Desktop): the panel and the player draw it, and on the Mac it lies where the title
// bar would be. An element with `data-window-bar` moves the window. Used by both apps (web/src, player/src).
import { inWindow } from "./edition.ts";

/** The panel's page that signs in and goes on to the player (web/src/routes/open.tsx). */
export const WATCH = "/open#to=watch";

/** What on a bar is for clicking, not for moving the window. */
const CONTROLS = "a, button, input, select, textarea, label, summary, [role=menu], [role=slider]";

interface Host {
  webkit?: { messageHandlers?: { loge?: { postMessage(m: string): void } } };
}

/** Moves the window by its bar and zooms it by a double click, where the window asks for that (macOS). */
export function installWindowBar(): void {
  const mac = (globalThis as Host).webkit?.messageHandlers?.loge;
  if (!inWindow || !mac) return;
  let from: { x: number; y: number } | null = null;
  const onBar = (e: MouseEvent) =>
    e.button === 0 &&
    e.target instanceof Element &&
    !!e.target.closest("[data-window-bar]") &&
    !e.target.closest(CONTROLS) &&
    !document.fullscreenElement;
  addEventListener("mousedown", (e) => {
    from = onBar(e) ? { x: e.screenX, y: e.screenY } : null;
  });
  // only once it moves: the window takes over from here, and the page never sees the button go up
  addEventListener("mousemove", (e) => {
    if (!from) return;
    if (!(e.buttons & 1)) from = null;
    else if (Math.abs(e.screenX - from.x) + Math.abs(e.screenY - from.y) > 3) {
      from = null;
      mac.postMessage("drag");
    }
  });
  addEventListener("mouseup", () => {
    from = null;
  });
  addEventListener("dblclick", (e) => {
    if (onBar(e)) mac.postMessage("zoom");
  });
}

/** Windows: the keys the Mac's menu has (⌘1, ⌘2 and ⌘,) with Ctrl. A browser keeps them for its tabs. */
export function installWindowKeys(go: { watch: () => void; settings: () => void }): void {
  if (!inWindow || (globalThis as Host).webkit?.messageHandlers?.loge) return;
  addEventListener("keydown", (e) => {
    if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
    const act = e.key === "1" ? go.watch : e.key === "2" || e.key === "," ? go.settings : undefined;
    if (!act) return;
    e.preventDefault();
    act();
  });
}
