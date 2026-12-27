// Labels for versions and tracks, built in the SPA from the server's data (resolution, HDR, languages, size).
import type { Track, Version } from "../../../../src/player/contracts.ts";
import type { MessageKey } from "../../i18n/en.ts";
import type { Translator } from "../../i18n/translate.ts";
import { formatNumber, languageName } from "../../lib/format.ts";
import { languageRank, resolvePrefer, versionLanguages } from "../player/language.ts";

/** 2160 → "4K", 1080 → "1080p", unknown → null. */
export function resolutionLabel(height: number | null): string | null {
  if (!height) return null;
  if (height >= 2000) return "4K";
  return `${height}p`;
}

/** Language codes as names in the app's language, without repeats: ["de", "en"] → "German, English". */
export function languageList(codes: readonly (string | null)[], lang: string): string | null {
  const unique = [...new Set(codes.filter((c): c is string => Boolean(c)).map((c) => c.toLowerCase()))];
  return unique.length ? unique.map((c) => languageName(c, lang)).join(", ") : null;
}

/** "Audio: German, English · Subtitles: English", or null when the version names no language. */
export function versionLanguagesLine(v: Version, tr: Translator): string | null {
  const { t } = tr;
  const audio = languageList(versionLanguages(v), tr.lang);
  const subs = languageList(
    v.subtitles.map((s) => s.language),
    tr.lang,
  );
  const parts = [audio ? t("version.audio", { list: audio }) : null, subs ? t("version.subs", { list: subs }) : null];
  return parts.filter(Boolean).join(" · ") || null;
}

/** The short label: "Library · 1080p", "Stream · 4K DV". */
export function versionShort(v: Version, { t }: Translator): string {
  const origin = v.origin === "local" ? t("version.local") : t("version.stream");
  const picture = [resolutionLabel(v.height), v.hdr].filter(Boolean).join(" ");
  return picture ? `${origin} · ${picture}` : origin;
}

/** The long label for menus: "Stream · 4K HDR10 · English, German · 18.2 GB". */
export function versionLong(v: Version, tr: Translator): string {
  return [
    versionShort(v, tr),
    languageList(versionLanguages(v), tr.lang),
    v.sizeGb != null ? tr.t("version.size", { size: formatNumber(v.sizeGb, 1) }) : null,
    v.ready === false ? tr.t("version.notReady") : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The second line in the version menu: audio and subtitle languages, or the stream's name. */
export function versionDetail(v: Version, tr: Translator): string {
  // here the name is what the user has to judge
  if (v.unsure && v.name) return v.name;
  return versionLanguagesLine(v, tr) ?? v.name ?? (v.origin === "stream" ? tr.t("version.atStart") : "");
}

export interface VersionGroup {
  label: MessageKey;
  versions: Version[];
}

/** The version menu's sections: in a preferred language, with no language given, in others, and what may be another film. */
export function groupVersions(
  versions: readonly Version[],
  prefer: readonly string[],
  originalLanguage: string | null,
): VersionGroup[] {
  const resolved = resolvePrefer(prefer, originalLanguage);
  const sure = versions.filter((v) => !v.unsure);
  const groups: VersionGroup[] = [
    { label: "version.groupPreferred", versions: sure.filter((v) => languageRank(v, resolved) < resolved.length) },
    { label: "version.groupUnknown", versions: sure.filter((v) => languageRank(v, resolved) === resolved.length) },
    { label: "version.groupOther", versions: sure.filter((v) => languageRank(v, resolved) > resolved.length) },
    { label: "version.groupUnsure", versions: versions.filter((v) => v.unsure) },
  ];
  return groups.filter((g) => g.versions.length > 0);
}

/** Whether the menu names its sections: with more than one, or when the only one is a warning. */
export const namesGroups = (groups: readonly VersionGroup[]): boolean =>
  groups.length > 1 || groups[0]?.label === "version.groupUnsure";

function channels(n: number | null, { t }: Translator): string | null {
  if (!n) return null;
  if (n === 1) return t("track.mono");
  if (n === 2) return t("track.stereo");
  return `${n - 1}.1`;
}

/** "German · AC3 · 5.1 · forced", plus the file's own title when it says more. */
export function trackLabel(track: Track, tr: Translator): string {
  const lang = track.language ? languageName(track.language, tr.lang) : tr.t("track.unknown");
  const parts = [lang, track.codec?.toUpperCase() ?? null, channels(track.channels, tr)];
  if (track.isForced) parts.push(tr.t("track.forced"));
  const base = parts.filter(Boolean).join(" · ");
  return track.title && !base.toLowerCase().includes(track.title.toLowerCase()) ? `${base} – ${track.title}` : base;
}
