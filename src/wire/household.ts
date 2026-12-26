// The people of a household (loge.yaml `profiles`): one Jellyfin account each, made and kept by Loge, so everyone has
// their own history, list and languages in the player and in every Jellyfin app. Loge touches only accounts it made
// itself; their Jellyfin ids are in state.json. A profile that is taken out of loge.yaml is switched off, never deleted.
//
// How an account may be used follows from its password, which is set from the panel at once and is not in loge.yaml:
//   none        opens without asking, at home only
//   4–7 signs   a PIN, at home only
//   8 or more   a password, also away from home
// "At home only" is Jellyfin's own rule per user (EnableRemoteAccess), and needs the visitors' real addresses. Without
// them (an adopted Jellyfin, or the user's own proxy in front) every profile needs a password.
import { randomBytes } from "node:crypto";
import type { Config } from "../config.ts";
import { type Ctx, done, type Outcome, ok, WARNING } from "../ctx.ts";
import { fronted } from "../front.ts";
import { HttpError, http, json } from "../http.ts";
import { AUTO_APPROVE_BITS, PERMISSION } from "../player/seerr.ts";
import { apiKey, jfHeaders } from "./jellyfin-users.ts";

export type Household = NonNullable<Config["profiles"]>[number];
/** `unset`: a random password nobody knows, until one is set in the panel */
export type Lock = "open" | "pin" | "password" | "unset";
export interface Account {
  /** empty while Jellyfin has not confirmed the new account yet */
  userId: string;
  lock: Lock;
  /** made, but its rules are not all set: an Apply that broke off; the next one goes on here */
  half?: true;
  /** switched off by Loge because the profile left loge.yaml (a lock of Jellyfin's own is not this) */
  off?: true;
}
/** state.json: profile id → its Jellyfin account */
export const ACCOUNTS_KEY = "jellyfin.profiles";
export const PIN_MIN = 4;
export const PASSWORD_MIN = 8;
/**
 * Wrong passwords in a row until Jellyfin locks the account; a new one from the panel opens it again. Only where a PIN
 * can be guessed. An account that works from outside has a real password and no such lock: anyone on the internet who
 * knows the name could otherwise lock its owner out.
 */
const attempts = (lock: Lock) => (lock === "password" ? -1 : 10);

type Policy = Record<string, unknown> & { IsDisabled?: boolean; IsAdministrator?: boolean };
interface User {
  Id: string;
  Name: string;
  Policy?: Policy;
  Configuration?: Record<string, unknown>;
}

/** Whether Jellyfin can tell who is at home. */
export const knowsHome = (c: Pick<Config, "adopt" | "access">) => !c.adopt?.jellyfin && fronted(c as Config);

/**
 * What the last Apply set up, next to what loge.yaml says now: a change of the access mode that is saved and not applied
 * yet must not let a PIN through while the old way in is still open.
 */
const HOME_KEY = "jellyfin.profilesHome";
export const homeHolds = (ctx: Pick<Ctx, "config" | "store">) =>
  knowsHome(ctx.config) && ctx.store.get<boolean>(HOME_KEY) !== false;

export const accountsOf = (store: Pick<Ctx["store"], "get">): Record<string, Account> =>
  store.get<Record<string, Account>>(ACCOUNTS_KEY) ?? {};

const lockFor = (password: string): Lock =>
  password === "" ? "open" : password.length < PASSWORD_MIN ? "pin" : "password";

/** Why this password will not do for a profile, or undefined. */
export function passwordProblem(ctx: Pick<Ctx, "config" | "store">, password: string): string | undefined {
  if (!homeHolds(ctx))
    return password.length < PASSWORD_MIN
      ? `at least ${PASSWORD_MIN} characters: Loge cannot tell here who is at home`
      : undefined;
  if (password !== "" && password.length < PIN_MIN) return `at least ${PIN_MIN} characters`;
  return undefined;
}

type JfCtx = Pick<Ctx, "url" | "config" | "secrets" | "store">;

function client(ctx: JfCtx, key: string) {
  const J = ctx.url("jellyfin");
  const headers = jfHeaders(key);
  return {
    users: () => json<User[]>(`${J}/Users`, { headers }),
    create: (Name: string, Password: string) => json<User>(`${J}/Users/New`, { headers, body: { Name, Password } }),
    policy: (u: User, change: Policy) =>
      json(`${J}/Users/${u.Id}/Policy`, { headers, body: { ...u.Policy, ...change } }),
    configuration: (u: User, change: Record<string, unknown>) =>
      json(`${J}/Users/Configuration?userId=${u.Id}`, { headers, body: { ...u.Configuration, ...change } }),
    rename: (u: User, Name: string) => json(`${J}/Users?userId=${u.Id}`, { headers, body: { ...u, Name } }),
    password: (id: string, NewPw: string) =>
      json(`${J}/Users/Password?userId=${id}`, { headers, body: NewPw ? { NewPw } : { ResetPassword: true } }),
    authorize: (id: string, code: string) =>
      http(`${J}/QuickConnect/Authorize?code=${encodeURIComponent(code)}&userId=${id}`, { method: "POST", headers }),
  };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The wiring step on Jellyfin. */
export async function profiles(ctx: Ctx): Promise<Outcome> {
  const jf = client(ctx, await apiKey(ctx));
  const home = knowsHome(ctx.config);
  if (ctx.store.get(HOME_KEY) !== home) ctx.store.set(HOME_KEY, home);
  const wanted = ctx.config.profiles ?? [];
  const accounts = accountsOf(ctx.store);
  // Written before each change it describes, so an Apply that breaks off anywhere can go on from it.
  const put = (id: string, a: Account | undefined) => {
    if (a) accounts[id] = a;
    else delete accounts[id];
    ctx.store.set(ACCOUNTS_KEY, accounts);
  };
  const did: string[] = [];
  const users = await jf.users();
  const isWanted = (id: string) => wanted.some((p) => p.id === id);

  for (const [id, a] of Object.entries(accounts)) {
    if (isWanted(id)) continue;
    const u = users.find((x) => x.Id === a.userId);
    if (!a.off) put(id, { ...a, off: true });
    if (u && !u.Policy?.IsDisabled) {
      await jf.policy(u, { IsDisabled: true });
      did.push(`${u.Name} switched off`);
    }
  }

  for (const p of wanted) {
    let u = users.find((x) => x.Id === accounts[p.id]?.userId);
    const other = users.find((x) => same(x.Name, p.name) && x.Id !== u?.Id);
    if (other) {
      const old = Object.keys(accounts).find((id) => accounts[id]?.userId === other.Id);
      if (old && !u && !isWanted(old)) {
        // the account of a profile that was taken out before: whoever adds it again gets it back, with its history
        const a = accounts[old] as Account;
        delete accounts[old];
        put(p.id, a);
        u = other;
      } else if (old) {
        // two profiles swap names, or one takes the name of a former one: that one steps aside. If it is still wanted
        // its own turn gives it the right name.
        const aside = `${other.Name.slice(0, 30)} ${randomBytes(4).toString("hex")}`;
        await jf.rename(other, aside);
        other.Name = aside;
      } else if (accounts[p.id]?.half && !accounts[p.id]?.userId && !other.Policy?.IsAdministrator) {
        // Loge asked for this account and never heard back; before that nobody had the name
        u = other;
        put(p.id, { userId: u.Id, lock: "unset", half: true });
      } else
        throw new Error(
          `Jellyfin already has a user ${other.Name} that Loge did not make: pick another name for ${p.name}`,
        );
    }
    if (!u) {
      put(p.id, { userId: "", lock: "unset", half: true });
      // Never without a password at first: Jellyfin lets a new account in from everywhere until its policy is set.
      u = await jf.create(p.name, randomBytes(24).toString("base64url"));
      put(p.id, { userId: u.Id, lock: "unset", half: true });
    }
    if (accounts[p.id]?.half) {
      const lock: Lock = home ? "open" : "unset";
      await jf.policy(u, {
        IsAdministrator: false,
        IsDisabled: false,
        EnableRemoteAccess: false,
        LoginAttemptsBeforeLockout: attempts(lock),
      });
      // like Loge's own user (jellyfin-users.ts `subtitleMode`); from here on the setting is theirs
      await jf.configuration(u, { SubtitleMode: "OnlyForced" });
      if (home) await jf.password(u.Id, "");
      put(p.id, { userId: u.Id, lock });
      did.push(`${p.name} added`);
    }
    const a = accounts[p.id] as Account;
    if (a.off) {
      await jf.policy(u, { IsDisabled: false });
      put(p.id, { userId: a.userId, lock: a.lock });
      did.push(`${p.name} is back`);
    }
    if (u.Name !== p.name) {
      const before = u.Name;
      await jf.rename(u, p.name);
      u.Name = p.name;
      did.push(`${before} is now ${p.name}`);
    }
    if (!home && (a.lock === "open" || a.lock === "pin")) {
      // the access mode changed: "at home only" no longer holds, so the account needs a password from now on
      await jf.password(u.Id, randomBytes(24).toString("base64url"));
      put(p.id, { userId: u.Id, lock: "unset" });
      did.push(`${p.name} needs a password now`);
    }
  }

  const unset = wanted.filter((p) => accounts[p.id]?.lock === "unset").map((p) => p.name);
  const note = unset.length ? `${WARNING}${unset.join(", ")}: set a password on the page Profiles` : "";
  if (did.length) return done([did.join(", "), note].filter(Boolean).join("; "));
  return ok(note || (wanted.length ? wanted.map((p) => p.name).join(", ") : "none"));
}
/** Set, change or (with "") remove a profile's password, at once. Also opens an account Jellyfin has locked. */
export async function setPassword(ctx: JfCtx, id: string, password: string): Promise<Account> {
  const problem = passwordProblem(ctx, password);
  if (problem) throw new Error(problem);
  const accounts = accountsOf(ctx.store);
  const a = accounts[id];
  if (!a?.userId || a.half || a.off) throw new Error("this account is not set up yet: run Apply first");
  const jf = client(ctx, await apiKey(ctx as Ctx));
  const u = (await jf.users()).find((x) => x.Id === a.userId);
  if (!u) throw new Error("this account is no longer in Jellyfin: run Apply to make it again");
  const lock = lockFor(password);
  const rule = {
    IsDisabled: false,
    // Jellyfin keeps counting where it was: without this the next typo locks the account again
    InvalidLoginAttemptCount: 0,
    EnableRemoteAccess: lock === "password",
    LoginAttemptsBeforeLockout: attempts(lock),
  };
  // A weaker password never meets an account that is open to the outside, whichever call fails.
  if (lock !== "password") await jf.policy(u, rule);
  await jf.password(u.Id, password);
  if (lock === "password") await jf.policy(u, rule);
  const next = { userId: u.Id, lock };
  ctx.store.set(ACCOUNTS_KEY, { ...accountsOf(ctx.store), [id]: next });
  return next;
}

/** Sign a TV or phone app in as this profile: the code is the one the app shows (Jellyfin's Quick Connect). */
export async function connectTv(ctx: JfCtx, id: string, code: string): Promise<void> {
  const a = accountsOf(ctx.store)[id];
  if (!a?.userId || a.half || a.off) throw new Error("this account is not set up yet: run Apply first");
  const r = await client(ctx, await apiKey(ctx as Ctx)).authorize(a.userId, code);
  if (r.status === 200 && r.text.trim() !== "false") return;
  if (r.status === 404 || r.status === 400 || r.status === 200)
    throw new Error("Jellyfin does not know this code. Codes run out after a few minutes: ask the app for a new one");
  if (r.status === 401 || r.status === 403)
    throw new Error("Quick Connect is switched off in Jellyfin (Dashboard → General)");
  throw new Error(`Jellyfin answered ${r.status}`);
}

export interface ProfileStatus {
  id: string;
  /** `new`: no account yet, it comes with the next Apply; `gone`: deleted in Jellyfin; `locked`: too many wrong tries */
  state: "new" | "ready" | "locked" | "gone" | "unknown";
  lock: Lock | null;
}

/** For the panel: what became of each profile. `unknown` while Jellyfin does not answer. */
export async function status(ctx: JfCtx): Promise<ProfileStatus[]> {
  const accounts = accountsOf(ctx.store);
  const wanted = ctx.config.profiles ?? [];
  const known = wanted.some((p) => accounts[p.id]);
  const users = known
    ? await apiKey(ctx as Ctx)
        .then((k) => client(ctx, k).users())
        .catch(() => undefined)
    : [];
  return wanted.map((p) => {
    const a = accounts[p.id];
    if (!a?.userId || a.half || a.off) return { id: p.id, state: "new", lock: null };
    const u = users?.find((x) => x.Id === a.userId);
    const state = !users ? "unknown" : !u ? "gone" : u.Policy?.IsDisabled ? "locked" : "ready";
    return { id: p.id, state, lock: a.lock };
  });
}

/** Jellyfin ids of the profiles whose favourites are not to be downloaded (they ask, or may not ask at all). */
export function notKept(ctx: Pick<Ctx, "config" | "store">): Set<string> {
  const accounts = accountsOf(ctx.store);
  const auto = new Set((ctx.config.profiles ?? []).filter((p) => p.newTitles === "auto").map((p) => p.id));
  return new Set(
    Object.entries(accounts)
      .filter(([id]) => !auto.has(id))
      .map(([, a]) => a.userId),
  );
}

const MANAGED = PERMISSION.REQUEST | AUTO_APPROVE_BITS;
export const requestBits = (how: Household["newTitles"]) =>
  how === "none" ? 0 : how === "ask" ? PERMISSION.REQUEST : PERMISSION.REQUEST | PERMISSION.AUTO_APPROVE;

/**
 * The wiring step on Loge's own Seerr: everyone is a user there, with the rights their profile says. Whoever left
 * loge.yaml keeps the user and loses those rights; they come back with the profile.
 */
export async function requesters(ctx: Ctx): Promise<Outcome> {
  const accounts = accountsOf(ctx.store);
  const people = ctx.config.profiles ?? [];
  const wanted = people.flatMap((p) => {
    const a = accounts[p.id];
    return a?.userId ? [{ ...p, userId: a.userId }] : [];
  });
  // by loge.yaml, not by `off`: the step on Jellyfin, which sets that, may have failed
  const former = Object.entries(accounts).flatMap(([id, a]) =>
    a.userId && !people.some((p) => p.id === id) ? [a.userId] : [],
  );
  if (!wanted.length && !former.length) return ok("none");
  const S = `${ctx.url("seerr")}/api/v1`;
  const headers = { "X-Api-Key": ctx.secrets.get("seerr.apikey") };
  interface Seerr {
    id: number;
    permissions: number;
    jellyfinUserId?: string | null;
    jellyfinUsername?: string | null;
    displayName?: string | null;
  }
  const plain = (x?: string | null) => (x ?? "").replaceAll("-", "").toLowerCase();
  const list = async () => (await json<{ results: Seerr[] }>(`${S}/user?take=1000`, { headers })).results;
  const did: string[] = [];
  const setRights = (u: Seerr, permissions: number) =>
    json(`${S}/user/${u.id}/settings/permissions`, { headers, body: { permissions } });
  let have = await list();
  // first, so that trouble with somebody else's user does not keep these rights alive
  for (const u of have.filter((x) => former.some((id) => plain(id) === plain(x.jellyfinUserId)))) {
    const want = u.permissions & ~MANAGED;
    if (want === u.permissions) continue;
    await setRights(u, want);
    did.push(`${u.jellyfinUsername || u.displayName || "a former profile"}: no requests (left the household)`);
  }
  const missing = wanted.filter((p) => !have.some((u) => plain(u.jellyfinUserId) === plain(p.userId)));
  if (missing.length) {
    await json(`${S}/user/import-from-jellyfin`, { headers, body: { jellyfinUserIds: missing.map((p) => p.userId) } });
    have = await list();
    did.push(`${missing.map((p) => p.name).join(", ")} added`);
  }
  for (const p of wanted) {
    const u = have.find((x) => plain(x.jellyfinUserId) === plain(p.userId));
    if (!u) throw new HttpError(502, "", `Seerr did not take ${p.name} over from Jellyfin`);
    // other rights (4K, managing requests) an admin gave in Seerr stay
    const want = (u.permissions & ~MANAGED) | requestBits(p.newTitles);
    if (want === u.permissions) continue;
    await setRights(u, want);
    did.push(
      `${p.name}: ${p.newTitles === "none" ? "no requests" : p.newTitles === "ask" ? "asks first" : "gets titles at once"}`,
    );
  }
  return did.length ? done(did.join(", ")) : ok(wanted.map((p) => p.name).join(", ") || "none");
}
