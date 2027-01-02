import { queryOptions } from "@tanstack/react-query";
import type { Me } from "../../../../src/player/contracts.ts";
import type { Translator } from "../../i18n/translate.ts";
import { ApiError, api } from "../../lib/api.ts";
import { formatWait } from "../../lib/format.ts";

export const meQueryKey = ["auth", "me"] as const;

export const meQueryOptions = queryOptions({
  queryKey: meQueryKey,
  queryFn: ({ signal }): Promise<Me> => api.me({ signal }),
  staleTime: 5 * 60_000,
});

/** The household's profiles, for whoever is not signed in. From outside there are none. */
export const profilesQuery = queryOptions({
  queryKey: ["profiles"],
  queryFn: ({ signal }) => api.profiles({ signal }),
  retry: false,
  staleTime: 0,
});

// Set when the app has just learned there is no session (guard 401, sign-out), so the sign-in page can skip its
// "already signed in?" probe and the extra 401 that comes with it.
let signedOut = false;

export function markSignedOut(): void {
  signedOut = true;
}

export function consumeSignedOut(): boolean {
  const was = signedOut;
  signedOut = false;
  return was;
}

/** Only same-origin app paths survive as a target after sign-in; anything else falls back to Start. */
export function safeRedirect(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return undefined;
  if (/^\/(login|auth\/|api\/|jf\/)/.test(value) || value === "/login") return undefined;
  return value;
}

export function loginErrorText(err: unknown, tr: Translator): string {
  const { t } = tr;
  if (!(err instanceof ApiError)) return t("login.failed");
  switch (err.code) {
    case "invalid-credentials":
      return t(err.detail === "loge-login-unavailable" ? "login.logeUnavailable" : "error.invalid-credentials");
    case "rate-limited":
      return err.retryAfter
        ? t("login.rateLimited", { wait: formatWait(err.retryAfter, tr) })
        : t("login.rateLimitedLater");
    case "network":
      return t("error.network");
    case "upstream-error":
    case "upstream-timeout":
    case "unavailable":
      return t("login.upstream");
    case "forbidden":
      return t("login.forbidden");
    default:
      return t("login.failed");
  }
}

export function initialOf(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toLocaleUpperCase() : "?";
}

/** Morning 5–11 h, afternoon 11–17 h, otherwise evening. */
export function greetingKey(date: Date): "greet.morning" | "greet.day" | "greet.evening" {
  const h = date.getHours();
  if (h >= 5 && h < 11) return "greet.morning";
  if (h >= 11 && h < 17) return "greet.day";
  return "greet.evening";
}
