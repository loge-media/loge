// Final test with streaming: a public-domain film found through Gelato's search must resolve to a playable stream.
import type { Ctx } from "./ctx.ts";
import { http, json } from "./http.ts";
import { apiKey, jfHeaders, userLogin } from "./wire/jellyfin.ts";

export const TITLES = [
  { name: "Night of the Living Dead", year: 1968 },
  { name: "Nosferatu", year: 1922 },
];

export interface Probe {
  ok: boolean;
  detail: string;
}

/** How long a source may stay silent, one source may take, and all of them together. */
const LIMITS = { stallMs: 45_000, sourceMs: 120_000, totalMs: 10 * 60_000 };

export async function streamProbe(ctx: Ctx, log: (m: string) => void, limits = LIMITS): Promise<Probe> {
  const end = Date.now() + limits.totalMs;
  const J = ctx.url("jellyfin");
  let h: ReturnType<typeof jfHeaders>;
  let uid: string | undefined;
  const login = await userLogin(ctx);
  if (login) {
    h = jfHeaders(login.AccessToken);
    uid = login.User.Id;
  } else {
    // No login for Loge: the user's own Jellyfin has one only when Loge's own Seerr needed it, and in Loge's own the
    // password may have been changed there. Look with Loge's API key, as one of its administrators sees the library.
    h = jfHeaders(await apiKey(ctx));
    const users = await json<{ Id: string; Policy?: { IsAdministrator?: boolean } }[]>(`${J}/Users`, { headers: h });
    uid = (users.find((u) => u.Policy?.IsAdministrator) ?? users[0])?.Id;
    if (!uid) throw new Error(ctx.config.adopt?.jellyfin ? "your Jellyfin has no user yet" : "Jellyfin has no user");
  }
  let last = "no title found";
  for (const t of TITLES) {
    log(`probe: search "${t.name}" (${t.year})`);
    const q = new URLSearchParams({
      userId: uid,
      searchTerm: t.name,
      IncludeItemTypes: "Movie",
      Recursive: "true",
      Limit: "20",
    });
    const items = await json<{ Items: { Id: string; Name: string; ProductionYear?: number }[] }>(`${J}/Items?${q}`, {
      headers: h,
      timeoutMs: 90_000,
    });
    const item = items.Items.find((i) => i.ProductionYear === t.year) ?? items.Items[0];
    if (!item) continue;
    const info = await json<{ MediaSources: { Id: string; Name?: string }[] }>(
      `${J}/Items/${item.Id}/PlaybackInfo?userId=${uid}`,
      { headers: h, body: { UserId: uid }, timeoutMs: 90_000 },
    );
    if (!info.MediaSources.length) {
      last = `${item.Name}: no streams`;
      continue;
    }
    // Like Gelato's playback failover: a source its add-on cannot resolve right now (cold cache, rate limit) answers
    // with a short placeholder video, so every source is tried until one delivers real bytes.
    const tried = info.MediaSources.slice(0, 20);
    let biggest = 0;
    const why = new Map<string, number>();
    const reasons = () => [...why].map(([k, n]) => `${n} × ${k}`).join(", ");
    for (const [i, src] of tried.entries()) {
      const left = end - Date.now();
      if (left <= 0)
        return {
          ok: false,
          detail: `${why.size ? `${item.Name}: ${i} of ${tried.length} sources tried, none played (${reasons()})` : last}; stopped after ${Math.round(limits.totalMs / 60_000)} minutes. The stream add-ons may be slow right now; try again in a few minutes.`,
        };
      const { got, error } = await readUpTo(
        `${J}/Videos/${item.Id}/stream?static=true&mediaSourceId=${src.Id}`,
        h,
        2 * 1048576,
        limits.stallMs,
        Math.min(limits.sourceMs, left),
      );
      log(
        `probe: ${item.Name}: source ${i + 1}/${tried.length}: ${Math.round(got / 1024)} KB${error ? `, ${error}` : ""}`,
      );
      if (got >= 1048576)
        return {
          ok: true,
          detail: `${item.Name} (${t.year}): ${info.MediaSources.length} streams, source ${i + 1} delivered ${(got / 1048576).toFixed(1)} MB`,
        };
      biggest = Math.max(biggest, got);
      const reason = error ?? "placeholder";
      why.set(reason, (why.get(reason) ?? 0) + 1);
    }
    if (why.size > 1 || !why.has("placeholder")) {
      last = `${item.Name}: none of ${tried.length} sources played (${reasons()}). The stream add-ons may be slow or refuse playback right now; try again in a few minutes.`;
      continue;
    }
    last = `${item.Name}: all ${tried.length} sources answered with a short placeholder (≤ ${Math.round(biggest / 1024)} KB) instead of the film. The stream add-ons refuse playback right now (cold cache or rate limit); try again in a few minutes.`;
  }
  return { ok: false, detail: last };
}

/**
 * Bytes read from a stream before stopping at `max` (or its end), and why it ended early. Never throws: a source that
 * drops or stalls is one that does not play, and the next one may.
 */
async function readUpTo(
  url: string,
  headers: Record<string, string>,
  max: number,
  stallMs: number,
  totalMs: number,
): Promise<{ got: number; error?: string }> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  const total = setTimeout(abort, totalMs);
  let stall = setTimeout(abort, stallMs);
  let got = 0;
  try {
    const r = await fetch(url, { headers, signal: stop.signal });
    if (r.status !== 200 && r.status !== 206) return { got, error: `HTTP ${r.status}` };
    const reader = r.body?.getReader();
    while (reader && got < max) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      clearTimeout(stall);
      stall = setTimeout(abort, stallMs);
    }
    return { got };
  } catch {
    return { got, error: stop.signal.aborted ? "timeout" : "connection failed" };
  } finally {
    clearTimeout(total);
    clearTimeout(stall);
    stop.abort(); // the rest of the film is not wanted
  }
}

/** Quick health of one service (for the services page). */
export async function quickHealth(url: string): Promise<boolean> {
  try {
    const r = await http(url, { timeoutMs: 2500 });
    return r.status >= 200 && r.status < 400;
  } catch {
    return false;
  }
}
