// Numbers, dates and durations: words from the catalogue, digits and dates in the browser's locale.
import { browserLocale } from "../i18n/locale.ts";
import type { Translator } from "../i18n/translate.ts";

export function formatNumber(n: number, digits = 0): string {
  return new Intl.NumberFormat(browserLocale(), { maximumFractionDigits: digits }).format(n);
}

export function formatDate(value: Date | string | number): string {
  return new Intl.DateTimeFormat(browserLocale(), { dateStyle: "medium" }).format(new Date(value));
}

/** A day without a time ("1970-05-02"), written out in the app's language and the same in every time zone. */
export function formatDay(day: string, lang: string): string {
  return new Intl.DateTimeFormat(lang, { dateStyle: "long", timeZone: "UTC" }).format(new Date(day));
}

/** e.g. "Friday, 23 October", in the app's language (it is a sentence, not a number). */
export function formatLongDate(value: Date, lang: string): string {
  return new Intl.DateTimeFormat(lang, { weekday: "long", day: "numeric", month: "long" }).format(value);
}

/** A time of day as this device writes it: "18:00", "6:00 PM". */
export function formatTime(value: number): string {
  return new Intl.DateTimeFormat(browserLocale(), { timeStyle: "short" }).format(value);
}

/** Runtime in minutes: 148 → "2 h 28 min". */
export function formatRuntime(minutes: number, { t }: Translator): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return t("runtime.m", { m });
  return m === 0 ? t("runtime.h", { h }) : t("runtime.hm", { h, m });
}

/** Waiting time in seconds as words, rounded up: 900 → "15 minutes". */
export function formatWait(seconds: number, { tn }: Translator): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes < 60) return tn("wait.minutes", minutes);
  return tn("wait.hours", Math.ceil(minutes / 60));
}

/** A playback position in seconds: 152 → "2:32", 3725 → "1:02:05". */
export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

export function formatMbit(bps: number, { t }: Translator): string {
  return t("unit.mbit", { n: formatNumber(bps / 1_000_000, bps < 10_000_000 ? 1 : 0) });
}

/** A file's size: "74 MB", "1.4 GB". */
export function formatBytes(bytes: number, { t }: Translator): string {
  if (bytes < 999_500_000) return t("unit.mb", { n: formatNumber(Math.max(1, bytes / 1_000_000)) });
  return t("version.size", { size: formatNumber(bytes / 1_000_000_000, 1) });
}

/** A language code as its name in the app's language: "de" → "German" / "Deutsch". */
export function languageName(code: string, lang: string): string {
  try {
    return new Intl.DisplayNames([lang], { type: "language" }).of(code) ?? code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}
