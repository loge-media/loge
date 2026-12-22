import type { Translator } from "../i18n/translate.ts";
import { ApiError } from "./api.ts";

/** The sentence for any error: the catalogue's line for an API code, else a general one. */
export function errorText(err: unknown, { t }: Translator): string {
  if (err instanceof ApiError) return t(`error.${err.code}`);
  return t("errorScreen.body");
}

/** No answer, or a gateway that could not reach Loge's server. */
export function isOffline(err: unknown): boolean {
  return err instanceof ApiError && (err.code === "network" || err.status === 502 || err.status === 504);
}
