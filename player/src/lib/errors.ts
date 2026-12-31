import type { Translator } from "../i18n/translate.ts";
import { ApiError } from "./api.ts";

/** Why there is no film behind a version, by the server's code (docs/player.md §2.7j); null for any other. */
export function noFilmText(detail: string | null | undefined, { t }: Translator): string | null {
  return detail === "not-ready" ? t("version.fetching") : null;
}

/** The debrid service does not have the version that was asked for yet. */
export const isNotReady = (err: unknown): boolean => err instanceof ApiError && err.detail === "not-ready";

/** The sentence for any error: the catalogue's line for an API code, else a general one. */
export function errorText(err: unknown, tr: Translator): string {
  if (err instanceof ApiError)
    return (err.code === "version-unavailable" && noFilmText(err.detail, tr)) || tr.t(`error.${err.code}`);
  return tr.t("errorScreen.body");
}

/** Whether the same question may get an answer later. A 4xx does not change; no connection, a 5xx and the like do. */
export const mayPass = (err: unknown): boolean => !(err instanceof ApiError && err.status >= 400 && err.status < 500);

/** Soon at first, for a server that restarts; then less and less, so a longer outage is not met with questions. */
const WAIT_S = [5, 10, 20, 40, 60];

/** How long the page waits before it asks again by itself, after so many tries in vain (use-failure.ts). */
export const askAgainMs = (tries: number): number => (WAIT_S[Math.min(tries, WAIT_S.length - 1)] ?? 60) * 1000;

/** No answer, or a gateway that could not reach Loge's server. */
export function isOffline(err: unknown): boolean {
  return err instanceof ApiError && (err.code === "network" || err.status === 502 || err.status === 504);
}
