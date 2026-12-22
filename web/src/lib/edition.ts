// Which Loge serves these pages: the server edition, or Loge Desktop (one laptop, streaming only, no Docker). The panel
// and the player write it into index.html (src/panel/server.ts, src/player/static.ts), so it is known before the first
// request. The player's pages (player/src) read it from here, too.
// Read through globalThis: the steps are tested in Node, where there is no document.
const g = globalThis as {
  document?: { documentElement: { dataset: Record<string, string | undefined> } };
  navigator?: { userAgent: string };
};
const data = g.document?.documentElement.dataset;
export const desktop = data?.edition === "desktop";
/**
 * Loge Desktop's own window (scripts/desktop/files/macos, windows) names itself in the user agent. Closing it ends Loge, so
 * the page offers no way to quit.
 */
export const inWindow = desktop && / LogeDesktop\//.test(g.navigator?.userAgent ?? "");
/** In the player on the desktop: the address of the panel, for "Settings" and for signing in again. */
export const panelUrl = desktop ? data?.panel : undefined;
