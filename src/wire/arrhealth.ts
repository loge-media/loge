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

/** Not for the user to act on: Loge pins the version of each app, and a newer one comes with a release of Loge. */
const PINNED = "UpdateCheck";

/**
 * What the apps say only because no indexer is set up: Prowlarr and the *arr apps call that an error, and the *arr apps
 * warn about searching on top. Indexers that are there but do not answer are something else and stay.
 */
function noIndexer(items: HealthItem[]): HealthItem[] {
  const missing = items.filter(
    (i) => i.type === "error" && (i.source === "IndexerCheck" || i.source === "IndexerRssCheck"),
  );
  return missing.length ? [...missing, ...items.filter((i) => i.source === "IndexerSearchCheck")] : [];
}

/** At most three sentences, then "and N more". */
const some = (xs: string[]) => (xs.length > 3 ? [...xs.slice(0, 3), `and ${xs.length - 3} more`] : xs).join("; ");

/**
 * The job's verdict from the apps' health lists and disk entries. `roots` are the media folders Loge set up, as the
 * apps see them; disks that hold none of them (`/config`, ...) are left out. `show` turns a root into the folder name
 * the user knows (the host path). `noSource`: no indexer is set up, because the user watches only their own files.
 */
export function downloadHealthResult(
  health: { app: App; items: HealthItem[] }[],
  disks: DiskSpace[],
  roots: string[],
  show: (root: string) => string = (r) => r,
  noSource = false,
): { status: "ok" | "failed"; detail: string } {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const { app, items } of health) {
    const expected = noSource ? noIndexer(items) : [];
    for (const i of items) {
      if (expected.includes(i) || i.source === PINNED) continue;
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
  const fine = `${health.map((h) => NAMES[h.app]).join(", ")} healthy`;
  return { status: "ok", detail: noSource ? `${fine}; no source is set up, so nothing is downloaded` : fine };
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
  const show = (root: string) => host + root.replace(/^\/media/, "");
  const r = downloadHealthResult(health, disks, roots, show, !ctx.config.sources.indexers.length);
  if (r.status === "failed") throw new Error(r.detail);
  return ok(r.detail);
}
