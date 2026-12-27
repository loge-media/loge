// Jellyfin startup, accounts and API access.
import { createHash } from "node:crypto";
import { versions, vol } from "../catalog.ts";
import { type Ctx, done, type Outcome, ok, WARNING } from "../ctx.ts";
import { errorText, HttpError, http, json, StopWaiting, until } from "../http.ts";
import type { Restored } from "../jellyfin-lock.ts";
import { resolveOwnImage } from "../own-image.ts";

const auth = (token?: string) =>
  `MediaBrowser Client="Loge", Device="controller", DeviceId="loge-controller", Version="${versions.loge}"${token ? `, Token="${token}"` : ""}`;

export const jfHeaders = (token?: string) => ({ Authorization: auth(token) });

/** Ends an `until()` at once when Jellyfin crashes again and again: nobody has to wait minutes for that. */
export async function comesUp(ctx: Pick<Ctx, "broken">): Promise<void> {
  const why = await ctx.broken?.("jellyfin");
  if (why) throw new StopWaiting(`jellyfin ${why}`);
}

/**
 * While Jellyfin migrates its database (first start, and after an image change) a stand-in server answers: /health and
 * /System/Info/Public say 200, every other call 503. On a slow host that lasts longer than the health wait, and the
 * wizard and every step after it failed (found by scripts/smoke.sh on a CI runner). Wait until the real API is there.
 *
 * The real server then loads for another moment (2 s in an empty library): it already asks for a login at
 * /Startup/Configuration (401), while everything open, also /System/Info/Public, says 503. So both have to answer, in
 * this order: the first tells the real server from the stand-in.
 */
export async function ready(ctx: Pick<Ctx, "url" | "broken">, timeoutMs = 300_000, everyMs = 2000): Promise<void> {
  const loaded = async (path: string) =>
    (await http(`${ctx.url("jellyfin")}${path}`, { headers: jfHeaders(), timeoutMs: 5000 })).status !== 503;
  await until(
    "the Jellyfin API (the server is still starting)",
    async () => {
      await comesUp(ctx);
      return (await loaded("/Startup/Configuration")) && (await loaded("/System/Info/Public"));
    },
    timeoutMs,
    everyMs,
  );
}

/** How often Loge looks whether a Jellyfin that does not answer waits for a lock that nobody holds. */
const LOOK_EVERY_MS = 45_000;

/**
 * Waits for Jellyfin's API like ready(). One that was cut off while it changed its database (a power cut, a kill) waits
 * for its own lock at every later start, without an end. Loge then puts the copy back that Jellyfin made before the
 * change (src/jellyfin-lock.ts). Returns what it did, for the user to read.
 */
export async function readyOrRestored(ctx: Ctx, lookEveryMs = LOOK_EVERY_MS, waitMs = 300_000, everyMs = 2000) {
  for (let left = waitMs; ; left -= lookEveryMs) {
    const failed = await ready(ctx, Math.min(left, lookEveryMs), everyMs).then(
      () => undefined,
      (e: Error) => e,
    );
    if (!failed) return undefined;
    const kept = await restoreDatabase(ctx);
    if (kept) {
      await ready(ctx, waitMs, everyMs).catch((e: Error) => {
        throw new Error(`${e.message}. ${CUT_OFF}, and the copy from before that does not start either. ${kept}`);
      });
      return `${CUT_OFF}. Loge put back Jellyfin's own copy from just before that, and Jellyfin made the change again. ${kept}; delete that folder once everything is there`;
    }
    // one that keeps crashing over something else does not get better by waiting
    if (left <= lookEveryMs || failed instanceof StopWaiting) throw failed;
  }
}

const CUT_OFF = "Jellyfin had been cut off while it changed its database";

/**
 * The folder for the database as it was. The point keeps the name readable: one as long without it is taken for a key
 * and blackened in the log (src/scrub.ts).
 */
export const keepName = (now = new Date()) => `loge-copy.${now.toISOString().slice(0, 19).replace(/[-:]/g, "")}`;

/** Runs src/jellyfin-lock.ts on the database of Loge's own Jellyfin. Undefined when nobody waits for an orphaned lock. */
async function restoreDatabase(ctx: Ctx): Promise<string | undefined> {
  // Loge Desktop looks before each start (src/desktop/services.ts); an adopted Jellyfin is not Loge's to stop
  if (ctx.native || ctx.config.adopt?.jellyfin) return undefined;
  const id = ctx.container("jellyfin");
  const image = id ? await resolveOwnImage(ctx.docker) : undefined;
  if (!id || !image) return undefined;
  const program = async <T>(...args: string[]) => {
    const r = await ctx.docker.runOnce(
      image,
      ["/app/src/jellyfin-lock.ts", ...args],
      [`${vol("jellyfin")}:/config`],
      "none",
      undefined,
      600_000, // the copy of a large library's database
      { entrypoint: ["node", "--disable-warning=ExperimentalWarning"] },
    );
    const line = r.output.trim().split("\n").at(-1) ?? "";
    if (r.code !== 0 || !line.startsWith("{")) throw new Error(`the repair ended without a result (${r.code})`);
    return JSON.parse(line) as T & { error?: string };
  };
  const file = "/config/data/jellyfin.db";
  // a Jellyfin at work may lock it for a moment: then there is nothing to say yet
  const look = await program<{ orphaned?: string }>("look", file).catch(() => undefined);
  if (!look?.orphaned) return undefined;
  ctx.log("jellyfin: was cut off while it changed its database, and waits for that since; stopping it to repair that");
  ctx.lockCheck?.();
  const name = keepName();
  const kept = `The database as it was is in the volume ${vol("jellyfin")}, folder data/${name}`;
  let failed: string | undefined;
  let restored = false;
  try {
    await ctx.docker.stop(id);
    if ((await ctx.docker.inspect(id))?.State.Running !== false) throw new Error("its container did not stop");
    const done = await program<Partial<Restored>>("restore", file, name).catch(async (e: Error) => {
      // no answer: whether it is done says the database itself
      const now = await program<{ lock?: string; error?: string }>("look", file).catch(() => undefined);
      if (now && !now.error && now.lock === undefined) return { kept: name, error: undefined, from: undefined };
      throw new Error(
        `${e.message}. If there is a folder data/${name} in the volume ${vol("jellyfin")}, it holds the database as it was`,
      );
    });
    if (done.error) throw new Error(done.error);
    if (!done.kept) throw new Error("the lock is gone");
    ctx.log(`jellyfin: put back its own copy ${done.from?.replace("/config/", "") ?? "from before"}. ${kept}`);
    restored = true;
  } catch (e) {
    failed = (e as Error).message;
  }
  try {
    await ctx.docker.start(id);
  } catch (e) {
    const why = `Jellyfin did not start again: ${(e as Error).message}`;
    if (restored) throw new Error(`${CUT_OFF}. Loge repaired that, but ${why}. ${kept}`);
    failed = `${failed}. ${why}`;
  }
  if (failed)
    throw new Error(
      `${CUT_OFF}, and waits for that since. Loge could not repair it: ${failed}. docs/updates.md says what to do by hand`,
    );
  return kept;
}

/**
 * Jellyfin's own language for Loge's locale, from the list Jellyfin offers (/Localization/Options): the language with
 * the country when there is such an entry, else the language alone, else one of its regional variants. English when
 * Jellyfin has none of them. Without the list: the bare language code, which Jellyfin has for most languages.
 */
export function uiCulture(
  locale: { language: string; country: string },
  options: { Value: string }[] | undefined,
): string {
  // Loge's language codes are ISO 639-1; Jellyfin lists Norwegian as Bokmål
  const language = locale.language.toLowerCase() === "no" ? "nb" : locale.language.toLowerCase();
  if (!options?.length) return language === "en" ? "en-US" : language;
  // some of Jellyfin's codes come with an underscore (ar_SA): compared alike, handed back as Jellyfin spells them
  const norm = (v: string) => v.toLowerCase().replaceAll("_", "-");
  const find = (want: string) => options.find((o) => norm(o.Value) === want)?.Value;
  return (
    find(`${language}-${locale.country.toLowerCase()}`) ??
    find(language) ??
    (language === "en" ? find("en-us") : undefined) ??
    options.find((o) => norm(o.Value).startsWith(`${language}-`))?.Value ??
    "en-US"
  );
}

export async function wizard(ctx: Ctx): Promise<Outcome> {
  const J = ctx.url("jellyfin");
  const restored = await readyOrRestored(ctx);
  const info = await json<{ StartupWizardCompleted: boolean }>(`${J}/System/Info/Public`);
  if (info.StartupWizardCompleted) return restored ? done(`${WARNING}${restored}`) : ok("wizard already completed");
  const { language, country } = ctx.config.locale;
  const h = jfHeaders();
  const cultures = await json<{ Value: string }[]>(`${J}/Localization/Options`, { headers: h }).catch(() => undefined);
  await json(`${J}/Startup/Configuration`, {
    headers: h,
    body: {
      ServerName: "Loge",
      UICulture: uiCulture(ctx.config.locale, Array.isArray(cultures) ? cultures : undefined),
      MetadataCountryCode: country,
      PreferredMetadataLanguage: language,
    },
  });
  const locale = localeName(language, country);
  ctx.store.set(LOCALE_KEY, { jellyfin: locale, loge: locale } satisfies LocaleMark);
  await json(`${J}/Startup/User`, { headers: h });
  await json(`${J}/Startup/User`, {
    headers: h,
    body: { Name: ctx.config.admin.user, Password: ctx.secrets.servicePassword() },
  });
  // set by Loge just now: the "login for apps" step has nothing to do
  ctx.store.set(LOGIN_KEY, loginMark(ctx));
  await json(`${J}/Startup/RemoteAccess`, {
    headers: h,
    // Loge Desktop is for this computer only
    body: { EnableRemoteAccess: !ctx.native, EnableAutomaticPortMapping: false },
  });
  await json(`${J}/Startup/Complete`, { headers: h, method: "POST" });
  return done(restored ? `${WARNING}${restored}` : `admin ${ctx.config.admin.user}`);
}

/**
 * What the last Apply knew: `jellyfin`, the language and country Loge set there (or found, on an install from before this
 * step), and `loge`, those of loge.yaml at that time.
 */
interface LocaleMark {
  jellyfin: string;
  loge: string;
}
const LOCALE_KEY = "jellyfin.locale";
const localeName = (language: unknown, country: unknown) => `${language || "?"}-${country || "?"}`;

/**
 * The language and country of titles, overviews and age ratings follow loge.yaml after the first start, too. Somebody who
 * changed them in Jellyfin keeps their choice: Loge writes only over what it knows from the last time, and only when
 * loge.yaml has changed since. On an install from before this step nobody can tell who set what is there, so it stays
 * until the next change in Loge. Loge Desktop always wrote its own there, and goes on from it.
 */
export async function metadataLocale(ctx: Ctx): Promise<Outcome> {
  const url = `${ctx.url("jellyfin")}/System/Configuration`;
  const h = jfHeaders(await apiKey(ctx));
  const cur = await json<Record<string, unknown>>(url, { headers: h });
  const { language, country } = ctx.config.locale;
  const loge = localeName(language, country);
  const jellyfin = localeName(cur.PreferredMetadataLanguage, cur.MetadataCountryCode);
  const mark = ctx.store.get<LocaleMark>(LOCALE_KEY);
  const remember = (m: LocaleMark) => {
    if (mark?.jellyfin !== m.jellyfin || mark.loge !== m.loge) ctx.store.set(LOCALE_KEY, m);
  };
  if (jellyfin === loge) {
    remember({ jellyfin, loge });
    return ok(`metadata in ${loge}`);
  }
  if (mark ? mark.jellyfin !== jellyfin || mark.loge === loge : !ctx.native) {
    if (!mark) remember({ jellyfin, loge });
    return ok(`kept as set in Jellyfin (${jellyfin}); Jellyfin's dashboard changes it`);
  }
  await json(url, { headers: h, body: { ...cur, PreferredMetadataLanguage: language, MetadataCountryCode: country } });
  remember({ jellyfin: loge, loge });
  return done(`metadata in ${loge} (titles already in the library change at their next metadata refresh)`);
}

const LOGIN_KEY = "jellyfin.login";
/** Which password Loge last set for its Jellyfin user (a hash); a user who changes it in Jellyfin later keeps theirs. */
const loginMark = (ctx: Pick<Ctx, "secrets">) =>
  createHash("sha256").update(`jellyfin:${ctx.secrets.servicePassword()}`).digest("hex");

interface Login {
  AccessToken: string;
  User: { Id: string };
}

/**
 * Sign in as Loge's Jellyfin user: with the services' password, or with the one from an install up to 0.2.1 while that
 * is still around (before the "login for apps" step has moved the user over). Undefined when Jellyfin takes neither.
 */
export async function userLogin(ctx: Pick<Ctx, "url" | "config" | "secrets">): Promise<Login | undefined> {
  for (const pw of [ctx.secrets.servicePassword(), ctx.secrets.legacyPassword()]) {
    if (pw === undefined) continue;
    const r = await http(`${ctx.url("jellyfin")}/Users/AuthenticateByName`, {
      headers: jfHeaders(),
      body: { Username: ctx.config.admin.user, Pw: pw },
    });
    if (r.status === 200) return JSON.parse(r.text) as Login;
  }
  return undefined;
}

type JfUser = { Id: string; Name: string; Policy?: Record<string, unknown> & { IsAdministrator?: boolean } };

/** Set a Jellyfin user's password with Loge's API key (an administrator's right; the old password is not needed). */
async function setPassword(ctx: Ctx, key: string, userId: string): Promise<void> {
  const J = ctx.url("jellyfin");
  const req = { headers: jfHeaders(key), body: { NewPw: ctx.secrets.servicePassword() } };
  const r = await http(`${J}/Users/Password?userId=${userId}`, req);
  // before Jellyfin 10.9 the user id was part of the path
  const res = r.status === 404 || r.status === 405 ? await http(`${J}/Users/${userId}/Password`, req) : r;
  if (res.status < 200 || res.status >= 300)
    throw new Error(`Jellyfin did not take the new password: ${res.status} ${res.text.slice(0, 200)}`);
}

/**
 * Loge's Jellyfin user has the services' password, the one the panel shows as the login for apps. An install from 0.2.1
 * or older had the panel's password there; it is replaced once, with the API key. Afterwards a hash in state says the
 * password was set, so somebody who changes it in Jellyfin later is left alone.
 */
export async function appsLogin(ctx: Ctx): Promise<Outcome> {
  const J = ctx.url("jellyfin");
  const name = ctx.config.admin.user;
  const mark = loginMark(ctx);
  if (ctx.store.get<string>(LOGIN_KEY) === mark) return ok(`${name}; the panel shows the password (Services)`);
  const key = await apiKey(ctx);
  const works = async () =>
    (
      await http(`${J}/Users/AuthenticateByName`, {
        headers: jfHeaders(),
        body: { Username: name, Pw: ctx.secrets.servicePassword() },
      })
    ).status === 200;
  if (await works()) {
    ctx.store.set(LOGIN_KEY, mark);
    return ok(`${name}; the panel shows the password (Services)`);
  }
  const u = (await json<JfUser[]>(`${J}/Users`, { headers: jfHeaders(key) })).find(
    (x) => x.Name.toLowerCase() === name.toLowerCase(),
  );
  if (!u)
    return ok(
      `${WARNING}Jellyfin has no user ${name} any more (renamed or deleted there?). "Open" in the panel signs in as that user; add it again in Jellyfin (Dashboard → Users) if you want that`,
    );
  await setPassword(ctx, key, u.Id);
  if (!(await works())) throw new Error(`Jellyfin does not accept the new password of ${u.Name}`);
  ctx.store.set(LOGIN_KEY, mark);
  return done(
    `${u.Name} has a new password: the login for apps, shown in the panel (Services). TV and phone apps that are signed in stay signed in`,
  );
}

/** Change some of a user's own settings, the rest goes back as it was. */
export async function saveConfiguration(
  ctx: Pick<Ctx, "url">,
  headers: Record<string, string>,
  u: { Id: string; Configuration?: Record<string, unknown> },
  change: Record<string, unknown>,
): Promise<void> {
  const J = ctx.url("jellyfin");
  const req = { headers, body: { ...u.Configuration, ...change } };
  const r = await http(`${J}/Users/Configuration?userId=${u.Id}`, req);
  // before Jellyfin 10.9 the user id was part of the path
  const res = r.status === 404 || r.status === 405 ? await http(`${J}/Users/${u.Id}/Configuration`, req) : r;
  if (res.status < 200 || res.status >= 300)
    throw new Error(`Jellyfin did not take ${Object.keys(change).join(", ")}: ${res.status} ${res.text.slice(0, 200)}`);
}

const SUBTITLES_KEY = "jellyfin.subtitles";

/**
 * The Jellyfin user Loge creates shows subtitles only when they are forced (a foreign-language scene), not whenever a
 * file flags one as "default". Releases often flag an English subtitle that way, and for a streamed title Jellyfin
 * then reads the whole remote file to get it out before playback starts (minutes for a large one). Set once per user,
 * and only while the setting is still Jellyfin's own default; whoever picks another mode in Jellyfin keeps it. In an
 * adopted Jellyfin only the account Loge added itself is touched.
 */
export async function subtitleMode(ctx: Ctx): Promise<Outcome> {
  const J = ctx.url("jellyfin");
  const h = jfHeaders(await apiKey(ctx));
  const name = ctx.config.admin.user;
  type User = JfUser & { Configuration?: Record<string, unknown> & { SubtitleMode?: string } };
  const u = (await json<User[]>(`${J}/Users`, { headers: h })).find((x) => x.Name.toLowerCase() === name.toLowerCase());
  if (!u) return ok(`no Jellyfin user ${name}`);
  if (ctx.config.adopt?.jellyfin && ctx.store.get<string>(LOGE_USER_KEY) !== u.Id)
    return ok(`${u.Name} is your own account: its subtitle setting stays yours`);
  if (ctx.store.get<string>(SUBTITLES_KEY) === u.Id)
    return ok("only forced subtitles by themselves (Jellyfin → Settings → Subtitles changes it)");
  const cur = u.Configuration?.SubtitleMode ?? "Default";
  if (cur !== "Default") {
    ctx.store.set(SUBTITLES_KEY, u.Id);
    return ok(`kept as set in Jellyfin (${cur})`);
  }
  await saveConfiguration(ctx, h, u, { SubtitleMode: "OnlyForced" });
  ctx.store.set(SUBTITLES_KEY, u.Id);
  return done(`${u.Name}: only forced subtitles by themselves (Jellyfin → Settings → Subtitles changes it)`);
}

/** A working API key for Jellyfin, created via an admin login when missing or revoked. */
export async function apiKey(ctx: Ctx): Promise<string> {
  const J = ctx.url("jellyfin");
  if (ctx.secrets.has("jellyfin.apikey")) {
    const k = ctx.secrets.get("jellyfin.apikey");
    const r = await http(`${J}/System/Info`, { headers: jfHeaders(k) });
    if (r.status === 200) return k;
    // it says nothing about the key: Jellyfin is starting or broken
    if (r.status >= 500) throw new HttpError(r.status, r.text, `GET /System/Info → ${r.status} ${errorText(r.text)}`);
  }
  const login = await userLogin(ctx);
  if (!login)
    throw new Error(
      `Jellyfin knows neither Loge's API key nor the login of ${ctx.config.admin.user}: add an API key named "loge" in Jellyfin (Dashboard → API Keys) and put it into secrets/jellyfin.apikey`,
    );
  const h = jfHeaders(login.AccessToken);
  const list = async () =>
    (await json<{ Items: { AccessToken: string; AppName: string }[] }>(`${J}/Auth/Keys`, { headers: h })).Items;
  let key = (await list()).find((k) => k.AppName === "loge")?.AccessToken;
  if (!key) {
    await json(`${J}/Auth/Keys?app=loge`, { method: "POST", headers: h });
    key = (await list()).find((k) => k.AppName === "loge")?.AccessToken;
  }
  if (!key) throw new Error("could not create a Jellyfin API key");
  ctx.secrets.set("jellyfin.apikey", key);
  return key;
}

export async function apiKeyStep(ctx: Ctx): Promise<Outcome> {
  const before = ctx.secrets.has("jellyfin.apikey") ? ctx.secrets.get("jellyfin.apikey") : undefined;
  const key = await apiKey(ctx);
  if (!before) return done("created");
  // e.g. after an import on a new host: the key file is there, this Jellyfin never saw the key
  return key === before ? ok("valid") : done("replaced: Jellyfin did not know the stored key");
}

/**
 * An adopted Jellyfin has the user's own administrator. Seerr becomes owner by signing in to Jellyfin, so Loge gets a
 * Jellyfin account there too (administrator, as Seerr needs), with the services' password. An existing user of that
 * name is used only when it takes that password; Loge never changes the user's accounts. The one exception is the
 * account Loge made itself up to 0.2.1, which had the panel's password: it is moved to the services' password once.
 */
export async function logeUser(ctx: Ctx): Promise<Outcome> {
  const J = ctx.url("jellyfin");
  const key = await apiKey(ctx);
  const h = jfHeaders(key);
  const name = ctx.config.admin.user;
  const takes = async (user: string, pw: string) =>
    (await http(`${J}/Users/AuthenticateByName`, { headers: jfHeaders(), body: { Username: user, Pw: pw } })).status ===
    200;
  const u = (await json<JfUser[]>(`${J}/Users`, { headers: h })).find(
    (x) => x.Name.toLowerCase() === name.toLowerCase(),
  );
  if (u) {
    let moved = false;
    if (!(await takes(u.Name, ctx.secrets.servicePassword()))) {
      // Loge's own account from before: it is in state as made by Loge, or it takes the old shared password
      const legacy = ctx.secrets.legacyPassword();
      const ours = ctx.store.get<string>(LOGE_USER_KEY) === u.Id || (!!legacy && (await takes(u.Name, legacy)));
      if (!ours)
        throw new Error(
          `your Jellyfin already has a user ${u.Name} with another password: give it the login for apps that Loge's panel shows (Services), or pick another Loge admin name`,
        );
      await setPassword(ctx, key, u.Id);
      moved = true;
    }
    if (!u.Policy?.IsAdministrator)
      throw new Error(`${u.Name} is not an administrator in your Jellyfin; Seerr needs one (Dashboard → Users)`);
    ctx.store.set(LOGE_USER_KEY, u.Id);
    return moved
      ? done(`${u.Name} has a new password: the login for apps, shown in the panel (Services)`)
      : ok(`${u.Name} (administrator)`);
  }
  const nu = await json<JfUser>(`${J}/Users/New`, {
    headers: h,
    body: { Name: name, Password: ctx.secrets.servicePassword() },
  });
  await json(`${J}/Users/${nu.Id}/Policy`, { headers: h, body: { ...nu.Policy, IsAdministrator: true } });
  ctx.store.set(LOGE_USER_KEY, nu.Id);
  return done(`added ${name} (administrator)`);
}

/** The id of the user Loge added to an adopted Jellyfin (so Loge knows the account is its own). */
export const LOGE_USER_KEY = "jellyfin.logeUser";
