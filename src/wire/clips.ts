// Has Jellyfin forget a stream it took for a clip, when the player finds that the film is there by now (docs/player.md
// §2.7j, src/player/clips.ts). Gelato looks into a stream once and keeps the length; only a row that was deleted is looked
// into again. Deleting takes an administrator's rights, which the player does not have.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Config, loadConfig } from "../config.ts";
import type { Ctx } from "../ctx.ts";
import { makeCtx } from "../engine.ts";
import { http, json } from "../http.ts";
import { type Clip, ClipsSchema } from "../player/contracts.ts";
import { isBrief } from "../player/runtime.ts";
import type { Store } from "../secrets.ts";
import { apiKey, jfHeaders } from "./jellyfin-users.ts";
import { internalUrl, playerAuth } from "./player.ts";

const MINUTE = 60_000;
/** Seconds the player may keep the question open. */
const WAIT = 50;
interface Row {
  Id: string;
  Path?: string;
  ProviderIds?: Record<string, string>;
  RunTimeTicks?: number | null;
}

/**
 * A stream of Gelato's. It hides the address behind this path and gives a row the title's own tags. A row with this id is
 * Gelato's to delete, and it never deletes a file. Nothing else is ever deleted here.
 */
const isStream = (row: Row): boolean => row.Path === "/stub" && !!row.ProviderIds?.Stremio;

/** Whether it is forgotten. What is no stream of Gelato's, or no clip any more, stays. */
export async function forgetClip(ctx: Ctx, clip: Clip): Promise<boolean> {
  if (clip.rowId === clip.itemId) return false;
  const J = ctx.url("jellyfin");
  const headers = jfHeaders(await apiKey(ctx));
  const users = await json<{ Id: string; Policy?: { IsAdministrator?: boolean } }[]>(`${J}/Users`, { headers });
  const admin = users.find((u) => u.Policy?.IsAdministrator)?.Id;
  if (!admin) return false;
  const q = `userId=${admin}`;
  const row = await json<Row>(`${J}/Items/${clip.rowId}?${q}`, { headers, timeoutMs: 10_000 });
  if (!isStream(row) || !isBrief(row.RunTimeTicks)) return false;
  // Named with a user, the request is Gelato's to answer: it keeps the address, which has a key in it, out of the log.
  await json(`${J}/Items/${clip.rowId}?${q}`, { method: "DELETE", headers, timeoutMs: 10_000 });
  // Gelato asks for a title's streams once an hour, and again after versions were merged. One alone cannot be merged:
  // Jellyfin says so (400) and changes nothing, but the streams are asked for anew.
  await http(`${J}/Videos/MergeVersions?ids=${clip.itemId}`, { method: "POST", headers, timeoutMs: 10_000 });
  return true;
}

/** One question to the player, and what comes of it. Returns how long to wait before the next one. */
export async function askForClips(ctx: Ctx, wait = WAIT): Promise<number> {
  const at = `${internalUrl(ctx)}/internal/clips`;
  const headers = playerAuth(ctx);
  const r = await http(`${at}?wait=${wait}`, { headers, timeoutMs: (wait + 10) * 1000 });
  // a player from before this
  if (r.status === 404) return 10 * MINUTE;
  if (r.status !== 200) return MINUTE / 2;
  for (const clip of ClipsSchema.parse(JSON.parse(r.text)).clips) {
    const ok = await forgetClip(ctx, clip).catch((e: Error) => {
      console.error(`clips: ${e.message}`);
      return false;
    });
    await http(at, { headers, body: { rowId: clip.rowId, ok }, timeoutMs: 10_000 });
  }
  return 0;
}

/** Goes on for as long as the process runs. Returns a stop function. */
export function forgetClips(
  dataDir: string,
  store: Store,
  ctxOf: (dataDir: string, config: Config, log: (m: string) => void) => Promise<Ctx> = makeCtx,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const next = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(tick, ms);
    timer.unref();
  };
  const tick = async () => {
    try {
      const path = join(dataDir, "loge.yaml");
      const config = existsSync(path) && store.get("panel.setupDone") ? loadConfig(path) : undefined;
      if (!config?.plugins.includes("player") || !config.plugins.includes("streaming")) return next(MINUTE);
      next(await askForClips(await ctxOf(dataDir, config, () => {})));
    } catch {
      // the player or Jellyfin is not there right now
      next(MINUTE / 2);
    }
  };
  next(1000);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
