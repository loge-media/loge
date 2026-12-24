// Final test with streaming: a public-domain film found through Gelato's search must resolve to a playable stream.
import type { Ctx } from "./ctx.ts";
import { http, json, until } from "./http.ts";
import { apiKey, foldersKnown, jfHeaders, plugin, startScan, userLogin } from "./wire/jellyfin.ts";

export const TITLES = [
  { name: "Night of the Living Dead", year: 1968 },
  { name: "Nosferatu", year: 1922 },
];

export interface Probe {
  ok: boolean;
  detail: string;
  /** A test title was found: what failed, if anything, were its streams. */
  found?: boolean;
}

/**
 * How long a source may stay silent, one source may take, and all of them together; how long the search may take to
 * find a title once the stream library's scan is started.
 */
const LIMITS = { stallMs: 45_000, sourceMs: 120_000, totalMs: 10 * 60_000, knownMs: 90_000 };

export async function streamProbe(ctx: Ctx, log: (m: string) => void, limits = LIMITS, again = false): Promise<Probe> {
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
  const search = (name: string) => {
    const q = new URLSearchParams({
      userId: uid,
      searchTerm: name,
      IncludeItemTypes: "Movie",
      Recursive: "true",
      Limit: "20",
    });
    return json<{ Items: { Id: string; Name: string; ProductionYear?: number }[] }>(`${J}/Items?${q}`, {
      headers: h,
      timeoutMs: 90_000,
    });
  };
  let last = "no title found";
  let found = false;
  for (const t of TITLES) {
    log(`probe: search "${t.name}" (${t.year})`);
    let items: Awaited<ReturnType<typeof search>>;
    try {
      items = await search(t.name);
    } catch (e) {
      // Gelato fails Jellyfin's search when it cannot ask its catalog: say that rather than "GET /Items → 500"
      const cat = await gelatoCatalog(ctx).catch(() => undefined);
      if (typeof cat === "string")
        return { ok: false, detail: `Jellyfin's search failed (${(e as Error).message}): ${cat}` };
      throw e;
    }
    const item = items.Items.find((i) => i.ProductionYear === t.year) ?? items.Items[0];
    if (!item) continue;
    found = true;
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
          found,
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
          found,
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
  if (found) return { ok: false, detail: last, found };
  // nothing found at all: that is not about streams, say why
  const why = await noTitle(ctx, log, limits, async (name) => (await search(name)).Items.length).catch(
    (e: Error) => `no title found (${e.message})`,
  );
  if (why === AGAIN && !again) return streamProbe(ctx, log, limits, true);
  return {
    ok: false,
    detail: why === AGAIN ? "Jellyfin's search found a test title and then none: try again in a minute" : why,
  };
}

/** The search may be tried again: it finds the test title now. */
const AGAIN = Symbol("again");

/**
 * Why Jellyfin's search found no test title, in the order Gelato depends on things: its configuration, the catalog it
 * searches, and Jellyfin having scanned the stream library. Before that scan Gelato skips every search ("No movie folder
 * found … rescan"), and a server's stream libraries are added without one. When the catalog has the title, the scan is
 * started (or the running one waited for) and the search tried until it finds it.
 */
async function noTitle(
  ctx: Ctx,
  log: (m: string) => void,
  limits: { knownMs: number },
  search: (name: string) => Promise<number>,
): Promise<string | typeof AGAIN> {
  const g = await gelatoSetup(ctx);
  if (typeof g === "string") return g;
  const { key, path } = g;
  const cat = await catalog(g.url);
  // a scan would not help: the catalog itself is the reason
  if (typeof cat === "string") return cat;
  const scan = await startScan(ctx, key);
  log(
    `probe: the catalog finds "${cat.title}", Jellyfin's search does not: the stream library is not scanned yet (library scan ${scan})`,
  );
  if (scan === "recent") {
    const known = await foldersKnown(ctx, [path], key);
    return `Gelato's catalog finds "${cat.title}", but Jellyfin's search returns nothing, although Loge had the libraries scanned less than six hours ago. ${
      known
        ? "Gelato's lines in Jellyfin's log say why (Dashboard → Logs)"
        : `No library in Jellyfin has ${path}: check its stream libraries (Dashboard → Libraries), run "Scan All Libraries", then try again`
    }`;
  }
  try {
    // Gelato remembers a missing folder for 10 seconds: a search in that time finds nothing even once it is there
    await until(
      "the search",
      async () => (await search(cat.title)) > 0,
      limits.knownMs,
      Math.min(3000, limits.knownMs),
    );
  } catch {
    return `Gelato skips the search because Jellyfin has not scanned the stream library yet. ${scan === "started" ? "Loge has started a library scan" : "Jellyfin is scanning its libraries"}: try again once it is through (Dashboard → Scheduled Tasks → Scan Media Library); with many files that can take a while`;
  }
  log("probe: the stream library is scanned now; searching again");
  return AGAIN;
}

/** Gelato's catalog and film folder, or why it has none. */
async function gelatoSetup(ctx: Ctx): Promise<{ key: string; url: string; path: string } | string> {
  const key = await apiKey(ctx);
  const p = await plugin(ctx, "Gelato");
  if (p?.Status !== "Active") return `Gelato is ${p ? `"${p.Status}"` : "not installed"} in Jellyfin: run Apply`;
  const cfg = await json<{ Url?: string; MoviePath?: string }>(`${ctx.url("jellyfin")}/Plugins/${p.Id}/Configuration`, {
    headers: jfHeaders(key),
  });
  if (!cfg.Url || !cfg.MoviePath) return "Gelato has no catalog or no film folder set up yet: run Apply";
  return { key, url: cfg.Url, path: cfg.MoviePath };
}

/** What is wrong with Gelato's setup or its catalog, if anything. */
async function gelatoCatalog(ctx: Ctx): Promise<string | undefined> {
  const g = await gelatoSetup(ctx);
  if (typeof g === "string") return g;
  const cat = await catalog(g.url);
  return typeof cat === "string" ? cat : undefined;
}

/**
 * Whether the catalog Gelato searches (AIOStreams) answers and finds a test title: the title, or why not. Only its host
 * is named: the manifest's path holds the AIOStreams login.
 */
async function catalog(manifest: string): Promise<{ title: string } | string> {
  let at = "AIOStreams";
  try {
    at = `AIOStreams at ${new URL(manifest).host}`;
  } catch {}
  const get = async (url: string) => {
    const r = await http(url, { timeoutMs: 20_000 });
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    return JSON.parse(r.text) as unknown;
  };
  const failed = (e: unknown) => {
    const c = (e as { cause?: { code?: string } }).cause?.code;
    return c ?? (e as Error).message;
  };
  type Manifest = { catalogs?: { type: string; id: string; extra?: { name: string }[] }[] };
  let m: Manifest;
  try {
    m = (await get(manifest)) as Manifest;
  } catch (e) {
    return `Gelato's catalog cannot be reached (${at}: ${failed(e)}): check that AIOStreams runs (Services) and run Apply`;
  }
  const search = (m.catalogs ?? []).find((c) => c.type === "movie" && c.extra?.some((x) => x.name === "search"));
  if (!search) return `Gelato's catalog (${at}) has no film search: run Apply, which sets it up`;
  const base = manifest.replace(/\/manifest\.json$/, "");
  for (const t of TITLES) {
    let metas: unknown[];
    try {
      const r = (await get(`${base}/catalog/movie/${search.id}/search=${encodeURIComponent(t.name)}.json`)) as {
        metas?: unknown[];
      };
      metas = r.metas ?? [];
    } catch (e) {
      return `Gelato's catalog (${at}) answers, but its film search fails (${failed(e)}); try again in a few minutes`;
    }
    if (metas.length) return { title: t.name };
  }
  return `Gelato's catalog (${at}) answers, but finds none of the test titles: its film search is empty right now (the metadata add-on may be down or rate-limited); try again in a few minutes`;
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
