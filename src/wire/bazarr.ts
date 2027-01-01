// Bazarr: API key (read from its config file), login, Sonarr/Radarr, one language profile from the language preset.
// Subtitle providers are the user's choice in Bazarr's own settings; Loge names none.

import { createHash } from "node:crypto";
import { parse } from "yaml";
import { endpoints, peerFrom } from "../adopt.ts";
import type { Config } from "../config.ts";
import { type Ctx, done, type Outcome, ok } from "../ctx.ts";
import { json } from "../http.ts";
import { arrApps } from "../plugins/meta.ts";

const PROFILE = "Loge";

/** Bazarr writes its API key into config.yaml on first start; there is no way to set it from outside beforehand. */
async function apiKey(ctx: Ctx): Promise<string> {
  const id = ctx.container("bazarr");
  if (!id) throw new Error("bazarr container not found");
  const buf = await ctx.docker.readFile(id, "/config/config/config.yaml");
  const key = buf ? (parse(buf.toString("utf8")) as { auth?: { apikey?: string } })?.auth?.apikey : undefined;
  if (!key) throw new Error("Bazarr has not written its API key yet (/config/config/config.yaml)");
  return key;
}

function client(ctx: Ctx, key: string) {
  const B = `${ctx.url("bazarr")}/api`;
  const headers = { "X-API-KEY": key };
  return {
    get: <T>(p: string) => json<T>(B + p, { headers }),
    /** Bazarr's settings endpoint takes form fields, `settings-<section>-<key>` (lists as repeated fields) */
    form: (p: string, fields: [string, string][]) =>
      json(B + p, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" },
        raw: new URLSearchParams(fields).toString(),
      }),
  };
}

/**
 * The `languages-enabled` fields for a profile in `langs`. Bazarr replaces its list with these, so the languages that
 * are enabled now go along: they are the user's (for a profile of their own), or those of an earlier preset.
 */
async function languageFields(b: ReturnType<typeof client>, langs: string[]): Promise<[string, string][]> {
  const all = await b.get<{ code2: string; enabled: boolean }[]>("/system/languages");
  const now = all.filter((l) => l.enabled).map((l) => l.code2);
  return [...new Set([...now, ...langs])].map((l) => ["languages-enabled", l]);
}

/** Subtitle languages from the language preset: the named languages in order, English when none is named. */
export function subtitleLanguages(c: Config): string[] {
  const named = [...c.presets.language.prefer, ...c.presets.language.require].filter(
    (l) => l !== "original" && l !== "unknown",
  );
  const out = [...new Set(named)];
  return out.length ? out : ["en"];
}

export interface Profile {
  profileId: number;
  name: string;
  items: {
    id: number;
    language: string;
    audio_exclude: string;
    audio_only_include?: string;
    hi: string;
    forced: string;
  }[];
  cutoff: number | null;
  mustContain: string[];
  mustNotContain: string[];
  originalFormat: boolean | null;
  tag?: string | null;
}

export function profileFor(c: Config, profileId: number): Profile {
  return {
    profileId,
    name: PROFILE,
    items: subtitleLanguages(c).map((language, i) => ({
      id: i + 1,
      language,
      audio_exclude: "False",
      audio_only_include: "False",
      hi: "False",
      forced: "False",
    })),
    cutoff: null,
    mustContain: [],
    mustNotContain: [],
    originalFormat: false,
    tag: null,
  };
}

type Settings = Record<string, Record<string, unknown>>;

export async function setup(ctx: Ctx): Promise<Outcome> {
  const b = client(ctx, await apiKey(ctx));
  const cur = await b.get<Settings>("/system/settings");
  const profiles = await b.get<Profile[]>("/system/languages/profiles");
  const mine = profiles.find((p) => p.name === PROFILE);
  const profileId = mine?.profileId ?? Math.max(0, ...profiles.map((p) => p.profileId)) + 1;
  const want = profileFor(ctx.config, profileId);
  const langs = want.items.map((i) => i.language);

  const user = ctx.config.admin.user;
  const pwHash = createHash("sha256").update(`bazarr:${ctx.secrets.servicePassword()}`).digest("hex");
  const apps = arrApps(ctx.config.content);
  const tv = apps.includes("sonarr");
  const film = apps.includes("radarr");
  const fields: Record<string, string | number | boolean> = {
    "general-use_sonarr": tv,
    "general-use_radarr": film,
    ...(tv
      ? {
          "general-serie_default_enabled": true,
          "general-serie_default_profile": profileId,
          "sonarr-ip": "sonarr",
          "sonarr-port": 8989,
          "sonarr-base_url": "/",
          "sonarr-ssl": false,
          "sonarr-apikey": ctx.secrets.apiKey("sonarr"),
        }
      : {}),
    ...(film
      ? {
          "general-movie_default_enabled": true,
          "general-movie_default_profile": profileId,
          "radarr-ip": "radarr",
          "radarr-port": 7878,
          "radarr-base_url": "/",
          "radarr-ssl": false,
          "radarr-apikey": ctx.secrets.apiKey("radarr"),
        }
      : {}),
    // its own login is on behind Loge's Caddy too (#27); the panel signs the browser in (src/panel/sso.ts)
    "auth-type": "form",
    "auth-username": user,
    // on by default in Bazarr; off as for Sonarr, Radarr and Prowlarr (src/plugins/downloads.ts)
    "analytics-enabled": false,
  };
  // Bazarr stores a base URL of "/" as "", and "None" as null.
  const norm = (k: string, v: unknown) =>
    k.endsWith("base_url")
      ? String(v ?? "").replace(/^\/+|\/+$/g, "")
      : v === null || v === undefined || v === ""
        ? "None"
        : String(v);
  const differs = Object.entries(fields).filter(([k, v]) => {
    const [sec = "", key = ""] = k.split("-");
    return norm(k, cur[sec]?.[key]) !== norm(k, v);
  });
  // a Bazarr that lost its config has another login type and no user: then the password goes along again
  const known = cur.auth?.type === "form" && String(cur.auth.username) === user;
  const loginOk = known && ctx.store.get<string>("bazarr.login") === pwHash;
  const profileOk =
    !!mine &&
    JSON.stringify(mine.items.map((i) => i.language)) === JSON.stringify(langs) &&
    mine.items.every((i) => i.hi === "False" && i.forced === "False");
  if (!differs.length && loginOk && profileOk)
    return ok(`profile ${langs.join(", ")}; ${[...(tv ? ["Sonarr"] : []), ...(film ? ["Radarr"] : [])].join(", ")}`);

  const form: [string, string][] = Object.entries(fields).map(([k, v]) => [`settings-${k}`, String(v)]);
  if (!loginOk) form.push(["settings-auth-password", ctx.secrets.servicePassword()]);
  if (!profileOk) {
    form.push(...(await languageFields(b, langs)));
    form.push(["languages-profiles", JSON.stringify([...profiles.filter((p) => p.name !== PROFILE), want])]);
  }
  await b.form("/system/settings", form);
  ctx.store.set("bazarr.login", pwHash);
  const what = [
    ...(differs.length ? [differs.map(([k]) => k).join(", ")] : []),
    ...(!profileOk ? [`profile ${langs.join(", ")}`] : []),
    ...(!loginOk ? ["login"] : []),
  ];
  return done(what.join("; "));
}

// ------------------------------------------------------------------ the user's own Bazarr (adopted)

/**
 * The only step on an adopted Bazarr: per *arr app the content needs, connected to the one Loge uses (same API key) →
 * nothing; connected to none → Loge fills in address and key and switches it on; connected to another one → an error,
 * never a change. Languages, profiles, providers, login, path mappings and everything else stay the user's. One opt-in
 * (`adopt.bazarr.languageProfile`, 2026-11-15): a Bazarr without any language profile gets Loge's.
 */
export async function adopted(ctx: Ctx): Promise<Outcome> {
  const mine = endpoints(ctx.store).bazarr?.name ?? "adopted";
  const b = client(ctx, ctx.secrets.get("bazarr.apikey"));
  const cur = await b.get<Settings>("/system/settings");
  const form: [string, string][] = [];
  const notes: string[] = [];
  for (const [app, port] of [
    ["sonarr", 8989],
    ["radarr", 7878],
  ] as const) {
    if (!arrApps(ctx.config.content).includes(app)) continue;
    const title = app === "sonarr" ? "Sonarr" : "Radarr";
    const used = cur.general?.[`use_${app}`] === true || cur.general?.[`use_${app}`] === "true";
    const key = ctx.secrets.apiKey(app);
    if (used && cur[app]?.apikey === key) {
      notes.push(`${title} connected`);
      continue;
    }
    if (used && cur[app]?.apikey)
      throw new Error(
        `your Bazarr (${mine}) is connected to another ${title} (${cur[app]?.ip}:${cur[app]?.port}) than the one Loge uses; Loge does not change that. Connect it to ${endpoints(ctx.store)[app]?.name ?? `your ${title}`} in Bazarr (Settings → ${title}), or switch Subtitles off`,
      );
    const at = peerFrom(ctx, "bazarr", app, port);
    form.push(
      [`settings-general-use_${app}`, "true"],
      [`settings-${app}-ip`, at.host],
      [`settings-${app}-port`, String(at.port)],
      [`settings-${app}-base_url`, at.urlBase || "/"],
      [`settings-${app}-ssl`, "false"],
      [`settings-${app}-apikey`, key],
    );
    notes.push(`connected to ${title}`);
  }
  const profiles = await b.get<Profile[]>("/system/languages/profiles");
  let hint = "";
  if (!profiles.length && ctx.config.adopt?.bazarr?.languageProfile) {
    // asked for in the panel ("Existing stack"), and only because there is none: Loge's profile, as in its own Bazarr
    const want = profileFor(ctx.config, 1);
    const langs = want.items.map((i) => i.language);
    form.push(...(await languageFields(b, langs)));
    form.push(["languages-profiles", JSON.stringify([want])]);
    for (const [app, kind] of [
      ["sonarr", "serie"],
      ["radarr", "movie"],
    ] as const) {
      if (!arrApps(ctx.config.content).includes(app)) continue;
      form.push(
        [`settings-general-${kind}_default_enabled`, "true"],
        [`settings-general-${kind}_default_profile`, "1"],
      );
    }
    notes.push(
      `added the language profile "${PROFILE}" (${langs.join(", ")}) as the default for new series and films; give it to the ones you already have in Bazarr (Series/Movies → mass edit)`,
    );
  } else if (!profiles.length)
    hint =
      '; it has no language profile yet, so it fetches nothing: tick "Add Loge\'s language profile" under Existing stack, or add one in Bazarr (Settings → Languages)';
  if (!form.length) return ok(`your own Bazarr; ${notes.join(", ")}${hint}`);
  await b.form("/system/settings", form).catch(async (e: unknown) => {
    const host = await numberHost(ctx);
    if (!host) throw e;
    throw new Error(
      `your Bazarr (${mine}) did not take the settings, probably because its host name ${host} reads as a number to Bazarr, which then refuses changes to its settings. Give its container a fixed host name (docker run --hostname, or hostname: in Compose), make it anew and apply again (${e instanceof Error ? e.message : String(e)})`,
      { cause: e },
    );
  });
  return done(`${notes.join(", ")}${hint}`);
}

/**
 * A host name that Bazarr reads as a number (#248): digits, with at most one `e` among them. Docker gives a container
 * without a host name of its own the first 12 hex digits of its id, and about 1 in 140 of those look like that.
 */
export const readsAsNumber = (host: string): boolean => /^\d+(e\d+)?$/i.test(host);

/** The adopted Bazarr's host name, when it is one of those. Only asked after a failed save: it never fails itself. */
async function numberHost(ctx: Ctx): Promise<string | undefined> {
  const id = endpoints(ctx.store).bazarr?.container;
  const host = id ? (await ctx.docker.inspect(id).catch(() => undefined))?.Config.Hostname : undefined;
  return host && readsAsNumber(host) ? host : undefined;
}
