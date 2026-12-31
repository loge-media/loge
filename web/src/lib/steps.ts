// Wizard order (first run), and the main navigation with the settings pages under it (afterwards). The pages are the same; which ones show depends on what the
// user wants Loge for (no films/series/anime → no hardware, sources or apply step).
import type { Cfg } from "./api.ts";
import { desktop } from "./edition.ts";

export type StepPath =
  | "/start"
  | "/storage"
  | "/access"
  | "/hardware"
  | "/language"
  | "/profiles"
  | "/adopt"
  | "/install"
  | "/sources"
  | "/apply"
  | "/test";

interface Item {
  to: StepPath | "/services" | "/updates" | "/loge-update" | "/doctor";
  label: string;
  /** only when the user watches films, series or anime */
  video?: boolean;
  /** not in Loge Desktop, which has no storage, network access or containers to set up */
  server?: boolean;
  /** only in Loge Desktop */
  desktop?: boolean;
  /** in the wizard part of that step's page, not a step of its own */
  within?: StepPath;
}

/** Whether a page exists for this configuration in this edition. */
const shown = (s: Item, c: Partial<Cfg> | undefined) =>
  (!s.video || watchesVideo(c)) && !(desktop ? s.server : s.desktop);

const STEPS: (Item & { to: StepPath })[] = [
  { to: "/start", label: "What for" },
  { to: "/storage", label: "Storage", server: true },
  { to: "/access", label: "Access", server: true },
  { to: "/hardware", label: "Hardware", video: true, server: true },
  { to: "/language", label: "Language" },
  { to: "/profiles", label: "Who watches", video: true, server: true },
  // before Install: what Loge finds running already decides what it creates
  { to: "/adopt", label: "Existing stack", server: true },
  { to: "/install", label: "Install", server: true }, // the desktop's services run from its first start on
  { to: "/sources", label: "Sources", video: true },
  // Sources applies what was picked on the same page, with its progress and a retry (web/src/routes/_app/sources.tsx)
  { to: "/apply", label: "Apply", video: true, within: "/sources" },
  { to: "/test", label: "Test" },
];

/**
 * After setup: the main navigation. "Settings" stands for the pages in SETTINGS and opens the first of them. On the
 * desktop all of this is "Settings", next to "Watch" in the same bar, so they have another name there.
 */
const MAIN: Item[] = [
  { to: "/services", label: "Services" },
  { to: "/sources", label: "Sources", video: true },
  { to: "/start", label: desktop ? "Setup" : "Settings" },
  { to: "/updates", label: "Updates", server: true },
  { to: "/loge-update", label: "Updates", desktop: true },
  { to: "/doctor", label: "Doctor", server: true }, // its checks are about Docker, folders and containers
];

/** The pages under "Settings", in the wizard's order. */
const SETTINGS: Item[] = [
  { to: "/start", label: "What for" },
  { to: "/storage", label: "Storage", server: true },
  { to: "/access", label: "Access", server: true },
  { to: "/hardware", label: "Hardware", video: true, server: true },
  { to: "/language", label: "Language & region" },
  { to: "/profiles", label: "Profiles", video: true, server: true },
  { to: "/adopt", label: "Existing stack", server: true },
  { to: "/apply", label: "Apply" },
  { to: "/test", label: "Test" },
];

/** Films, series or anime picked (the default before the first page is saved). */
export const watchesVideo = (c: Partial<Cfg> | undefined) => (c?.content ?? ["movies", "series"]).length > 0;

/** What the wizard knows beyond the config: `adopt` false once the scan found nothing on this host (see `showsAdopt`). */
export interface Seen {
  adopt?: boolean;
}

export const stepsFor = (c: Partial<Cfg> | undefined, seen: Seen = {}) =>
  STEPS.filter((s) => !s.within && shown(s, c) && (s.to !== "/adopt" || seen.adopt !== false)) as (Item & {
    to: StepPath;
  })[];

/** The wizard step a saved checkpoint opens: "/apply" (saved by Sources, and by versions before 0.3) is on Sources. */
export const stepOf = (path: string | null | undefined): string | undefined =>
  STEPS.find((s) => s.to === path)?.within ?? path ?? undefined;

/** Where a page or checkpoint stands in the wizard's full order (hidden steps included); -1 for none. */
export const stepOrder = (path: string | null | undefined) => STEPS.findIndex((s) => s.to === stepOf(path));

/**
 * Whether the wizard shows "Existing stack": not once the scan found no media container, none is in the config and no
 * container holds a port Loge needs. While the scan runs, and when it failed, it does: a failed scan is not an empty one.
 */
export const showsAdopt = (
  r: { found: readonly unknown[]; configured: object; clashes?: readonly unknown[] } | undefined,
) => !r || r.found.length > 0 || Object.keys(r.configured).length > 0 || (r.clashes?.length ?? 0) > 0;
export const mainFor = (c: Partial<Cfg> | undefined) => MAIN.filter((s) => shown(s, c));
export const settingsFor = (c: Partial<Cfg> | undefined) => SETTINGS.filter((s) => shown(s, c));
/** Whether the panel has a page of its own at this path. */
export const isPage = (path: string) => [...STEPS, ...MAIN, ...SETTINGS].some((s) => s.to === path);
export const isSetting = (path: string) => SETTINGS.some((s) => s.to === path);

export function nextStep(from: StepPath, c: Partial<Cfg> | undefined, seen: Seen = {}): StepPath {
  const all = stepsFor(c, seen);
  const i = all.findIndex((s) => s.to === from);
  if (i < 0) {
    // a step that no longer applies: continue with the first later one that does
    const j = STEPS.findIndex((s) => s.to === from);
    return all.find((s) => STEPS.findIndex((x) => x.to === s.to) > j)?.to ?? "/test";
  }
  return all[Math.min(i + 1, all.length - 1)]?.to ?? "/start";
}

/**
 * Whether Loge picks indexers: only for a Prowlarr it fills, its own or an adopted one. With the user's own Sonarr or
 * Radarr and no Prowlarr adopted, the indexers are theirs (the catalog answers 409), and Sources must not wait for it.
 */
export const picksIndexers = (
  c: { plugins?: readonly string[]; adopt?: { sonarr?: unknown; radarr?: unknown; prowlarr?: unknown } } | undefined,
) => !!c?.plugins?.includes("downloads") && (!(c.adopt?.sonarr || c.adopt?.radarr) || !!c.adopt?.prowlarr);
