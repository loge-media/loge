// The Loge login in the player (docs/player.md §2.4). Only the panel can check it: the player passes name and password on
// once, on the loge network, and keeps neither. For the right one the panel makes a Jellyfin session by Quick Connect
// and hands it over as it does for "Open" (`/internal/handoff`), so the answer is only a one-time code. The player still
// has no Jellyfin key and no password hash.
import { LOGE_PASSWORD, PanelSignInAnswerSchema, type PlayerSettings } from "./contracts.ts";
import { type Fetch, trimBase } from "./http.ts";

/**
 * `no`: not the Loge login. `skipped`: cannot be one, so the panel was not asked. `unreachable`: the panel did not
 * answer, so nobody knows. `failed`: it is the Loge login, but the panel could not make the session (Jellyfin is down,
 * or an adopted one has no such user). `limited`: too many tries for this name, the panel did not look.
 */
export type PanelAnswer =
  | { is: "code"; code: string }
  | { is: "limited"; retryAfterS: number }
  | { is: "no" | "skipped" | "unreachable" | "failed" };

/** The page gives up after 15 s. */
const TIMEOUT_MS = 10_000;

/**
 * Asked for every name alike, so nothing in the answer or its time tells which name is the Loge user's. A password too
 * short or too long for a Loge login (every PIN) goes nowhere.
 */
export async function askPanel(
  doFetch: Fetch,
  loge: PlayerSettings["loge"],
  token: string,
  username: string,
  password: string,
): Promise<PanelAnswer> {
  if (!loge || password.length < LOGE_PASSWORD.min || password.length > LOGE_PASSWORD.max) return { is: "skipped" };
  try {
    const res = await doFetch(`${trimBase(loge.url)}/api/player/sign-in`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ username, password }),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 429) {
      await res.body?.cancel();
      return { is: "limited", retryAfterS: Math.min(3600, Math.max(1, Number(res.headers.get("retry-after")) || 60)) };
    }
    if (res.status === 502) {
      await res.body?.cancel();
      return { is: "failed" };
    }
    const answer = PanelSignInAnswerSchema.safeParse(res.status === 200 ? await res.json() : null);
    if (!answer.success) return { is: "unreachable" };
    return answer.data.code ? { is: "code", code: answer.data.code } : { is: "no" };
  } catch {
    return { is: "unreachable" };
  }
}
