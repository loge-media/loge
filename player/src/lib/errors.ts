import type { Translator } from "../i18n/translate.ts";
import { ApiError } from "./api.ts";

/** Why there is no film behind a version, by the server's code (docs/player.md §2.7i); null for any other. */
export function noFilmText(detail: string | null | undefined, { t }: Translator): string | null {
  if (detail === "not-ready") return t("version.fetching");
  return detail === "clip" ? t("version.clip") : null;
}

/** The debrid service does not have the version that was asked for yet. */
export const isNotReady = (err: unknown): boolean => err instanceof ApiError && err.detail === "not-ready";

/** The sentence for any error: the catalogue's line for an API code, else a general one. */
export function errorText(err: unknown, tr: Translator): string {
  if (err instanceof ApiError)
    return (err.code === "version-unavailable" && noFilmText(err.detail, tr)) || tr.t(`error.${err.code}`);
  return tr.t("errorScreen.body");
}

/** No answer, or a gateway that could not reach Loge's server. */
export function isOffline(err: unknown): boolean {
  return err instanceof ApiError && (err.code === "network" || err.status === 502 || err.status === 504);
}
