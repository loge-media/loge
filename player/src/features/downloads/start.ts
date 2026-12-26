// What "Download" does once everything is chosen. Apart from the dialog, because an app has its own way to get a file
// onto the device (docs/player.md §2.4.6) and only needs another version of this module.
import type { Download, DownloadRequest } from "../../../../src/player/contracts.ts";
import { api } from "../../lib/api.ts";

/** Asks the server for the file. An original is ready at once; everything else is converted first. */
export const startDownload = (body: DownloadRequest): Promise<Download> => api.startDownload(body);

/** Hands a finished file to the browser, which loads it like any other and goes on after a break. */
export function saveFile(d: Pick<Download, "url" | "fileName">): void {
  if (!d.url) return;
  const a = document.createElement("a");
  a.href = d.url;
  a.download = d.fileName;
  document.body.append(a);
  a.click();
  a.remove();
}
