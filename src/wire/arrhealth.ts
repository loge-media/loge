// Job "download-health": the download apps' own health list and the free space of the media folders.

import { storageLayout } from "../config.ts";
import { type Ctx, type Outcome, ok, WARNING } from "../ctx.ts";
import { arrApps } from "../plugins/meta.ts";
import { arrClient } from "./arr.ts";

/** One entry of `GET /api/v3/health` (Prowlarr: `/api/v1/health`). */
export interface HealthItem {
  source?: string;
  type: string;
  message: string;
}

/** One entry of `GET /api/v3/diskspace`: a mount point as the app sees it, sizes in bytes. */
export interface DiskSpace {
  path: string;
  freeSpace: number;
  totalSpace: number;
}

const NAMES = { prowlarr: "Prowlarr", sonarr: "Sonarr", radarr: "Radarr" } as const;
type App = keyof typeof NAMES;

const GiB = 1024 ** 3;
const size = (b: number) => (b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : `${(b / 1e9).toFixed(1)} GB`);

/** The longest disk path that holds `folder`, or undefined. */
function diskOf(folder: string, disks: DiskSpace[]): DiskSpace | undefined {
  const holds = (p: string) => p === "/" || folder === p || folder.startsWith(`${p.replace(/\/+$/, "")}/`);
  return disks.filter((d) => holds(d.path)).sort((a, b) => b.path.length - a.path.length)[0];
}

/**
 * Errors of an app that follow from the sources the user picked, not from something broken: by the check's name, as the
 * message is in the app's language. The check has a second result, all RSS sources failing for the moment, which is a
 * warning already.
 */
const CHOSEN: Record<string, (app: App) => string> = {
  IndexerRssCheck: (app) =>
    `no source reports new releases by itself (RSS), so ${app === "radarr" ? "films" : "new episodes"} come only when they are searched for; add a source with RSS on Sources to change that`,
};

/** At most three sentences, then "and N more". */
const some = (xs: string[]) => (xs.length > 3 ? [...xs.slice(0, 3), `and ${xs.length - 3} more`] : xs).join("; ");

/**
 * The job's verdict from the apps' health lists and disk entries. `roots` are the media folders Loge set up, as the
 * apps see them; disks that hold none of them (`/config`, ...) are left out. `show` turns a root into the folder name
 * the user knows (the host path).
 */
export function downloadHealthResult(
  health: { app: App; items: HealthItem[] }[],
  disks: DiskSpace[],
  roots: string[],
  show: (root: string) => string = (r) => r,
): { status: "ok" | "failed"; detail: string } {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const { app, items } of health) {
    for (const i of items) {
      const chosen = i.type === "error" ? CHOSEN[i.source ?? ""] : undefined;
      if (chosen) warnings.push(`${NAMES[app]}: ${chosen(app)}`);
      else if (i.type === "error") errors.push(`${NAMES[app]}: ${i.message}`);
      else if (i.type === "warning") warnings.push(`${NAMES[app]}: ${i.message}`);
    }
  }
  const seen = new Set<string>();
  for (const root of roots) {
    const d = diskOf(root, disks);
    if (!d?.totalSpace || seen.has(d.path)) continue;
    seen.add(d.path);
    const share = d.freeSpace / d.totalSpace;
    const line = `Media folder ${show(root)}: ${size(d.freeSpace)} free of ${size(d.totalSpace)}`;
    if (share < 0.05 || d.freeSpace < 10 * GiB) errors.push(line);
    else if (share < 0.15) warnings.push(line);
  }
  if (errors.length) return { status: "failed", detail: some(errors) };
  if (warnings.length) return { status: "ok", detail: `${WARNING}${some(warnings)}` };
  return { status: "ok", detail: `${health.map((h) => NAMES[h.app]).join(", ")} healthy` };
}

export async function downloadHealth(ctx: Ctx): Promise<Outcome> {
  const st = storageLayout(ctx.config);
  const media = arrApps(ctx.config.content);
  const apps: App[] = ["prowlarr", ...media];
  const health = await Promise.all(
    apps.map(async (app) => ({ app, items: await arrClient(ctx, app).get<HealthItem[]>("/health") })),
  );
  const disks = (await Promise.all(media.map((app) => arrClient(ctx, app).get<DiskSpace[]>("/diskspace")))).flat();
  const roots = media.map((app) => (app === "radarr" ? st.movies : st.tv));
  // Sonarr and Radarr see the media folder as /media (storageLayout)
  const host = ctx.config.storage.media.replace(/\/+$/, "");
  const r = downloadHealthResult(health, disks, roots, (root) => host + root.replace(/^\/media/, ""));
  if (r.status === "failed") throw new Error(r.detail);
  return ok(r.detail);
}
