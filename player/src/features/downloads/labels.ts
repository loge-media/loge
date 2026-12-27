import type { Download, DownloadChoice, DownloadOptions } from "../../../../src/player/contracts.ts";
import type { Translator } from "../../i18n/translate.ts";
import { noFilmText } from "../../lib/errors.ts";
import { formatBytes, formatDate, formatMbit, formatNumber, formatWait } from "../../lib/format.ts";
import { resolutionLabel } from "../item/labels.ts";

/** Good on a phone and a tablet, and still small. */
const USUAL = 2_000_000;

/** From small to big; the file as it is comes last. */
export const inOrder = (choices: readonly DownloadChoice[]): DownloadChoice[] =>
  [...choices].sort((a, b) => (a.maxBitrate ?? Number.POSITIVE_INFINITY) - (b.maxBitrate ?? Number.POSITIVE_INFINITY));

/** The size that is chosen when the dialog opens: 720p, else the biggest below it, else what there is. */
export function usualChoice(choices: DownloadOptions["choices"]): DownloadChoice | undefined {
  const all = inOrder(choices);
  return all.findLast((c) => c.maxBitrate !== null && c.maxBitrate <= USUAL) ?? all[0];
}

/** "720p" and "2 Mbit/s", or "Original" and "1080p · MKV". */
export function choiceLabel(c: DownloadChoice, tr: Translator): { name: string; detail: string } {
  const height = resolutionLabel(c.height);
  if (c.maxBitrate === null)
    return {
      name: tr.t("quality.original"),
      detail: [height, c.container.toUpperCase(), tr.t("quality.originalHint")].filter(Boolean).join(" · "),
    };
  return { name: height ?? formatMbit(c.maxBitrate, tr), detail: formatMbit(c.maxBitrate, tr) };
}

export function sizeLabel(d: Pick<DownloadChoice, "bytes" | "exact">, tr: Translator): string | null {
  if (d.bytes === null) return null;
  const size = formatBytes(d.bytes, tr);
  return d.exact ? size : tr.t("download.about", { size });
}

/** It waits until the debrid service has the film. Nobody knows how far that is. */
export const forService = (d: Pick<Download, "state" | "detail">): boolean =>
  d.state === "queued" && d.detail === "not-ready";

/** The line below a download: what it does, or what it waits for. */
export function stateLabel(d: Download, tr: Translator): string {
  const { t } = tr;
  if (d.state === "failed" && (d.detail === "given-up" || d.detail === "version-gone"))
    return t(`download.failed.${d.detail}`);
  if (d.state === "failed") return noFilmText(d.detail, tr) ?? t(`download.failed.${d.error ?? "source"}`);
  if (d.state === "ready") return d.expiresAt ? t("download.readyUntil", { date: formatDate(d.expiresAt) }) : "";
  const percent = formatNumber(Math.floor(d.progress * 100));
  if (d.state === "converting")
    return d.secondsLeft === null
      ? t("download.converting", { percent })
      : t("download.convertingLeft", { percent, time: formatWait(d.secondsLeft, tr) });
  if (forService(d)) return t("download.waiting.service");
  return t(`download.waiting.${d.waiting ?? "queue"}`);
}

/** "Tide Station · S1 E2 – Low Water", or the film's name. */
export function downloadTitle(d: Download, tr: Translator): string {
  const { item } = d;
  if (item.season === null || item.episode === null) return item.name;
  const number = tr.t("download.episode", { s: item.season, e: item.episode });
  return `${item.seriesName ? `${item.seriesName} · ` : ""}${number} – ${item.name}`;
}
