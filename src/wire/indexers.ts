// The indexers picked on Sources, in Prowlarr: added, kept up to date with their fields, and removed again when unticked.
// Only what Loge added itself is ever changed or removed, and only as long as nobody has changed it in Prowlarr.

import { createHash } from "node:crypto";
import { type Ctx, done, type Outcome, ok, WARNING } from "../ctx.ts";
import { HttpError, redact } from "../http.ts";
import { arrApps } from "../plugins/meta.ts";
import { arrClient, type Resource, tagId } from "./arr.ts";

interface Field {
  name: string;
  value?: unknown;
  type?: string;
}

interface Indexer extends Resource {
  definitionName?: string;
  added?: string;
  fields: Field[];
}

interface Wanted {
  name: string;
  fields: Record<string, unknown>;
}

/** Hashes by name: Prowlarr masks some values on read, and none of them belongs in state.json. */
type Hashes = Record<string, string>;

/** State `prowlarr.added`: what Loge knows about an indexer the config names, by its name in lower case. */
export interface Known {
  /** the fields of loge.yaml as they last reached Prowlarr */
  fields: Hashes;
  /** Only for one Loge added. The time it was added tells it from another one that has the same id in another Prowlarr. */
  loge?: { id: number; added: string; settings: Hashes };
}

/** State `prowlarr.failed`: an indexer Prowlarr did not take, by its name in lower case. */
interface Failure {
  at: number;
  /** hash of the fields it was tried with; others are tried at once. Missing: carried over from an older Loge */
  fields?: string;
  /** not in the catalog: asked again every time, the catalog grows on its own */
  unlisted?: boolean;
  /** Prowlarr named a field as wrong: the same fields would be refused again */
  rejected?: boolean;
  /** shown to the user; never holds a field's value */
  why?: string;
  /** sent to Prowlarr, which has not answered: it may be added all the same */
  sent?: boolean;
}

/** How long an indexer that could not be added is left alone before the next try. */
const RETRY_AFTER_MS = 24 * 3600_000;
/**
 * Prowlarr asks the site before it answers, more than once and up to 100 s each time, and adds the indexer also when
 * nobody waits any more (seen with 2.6.5). Loge would then have no record of adding it.
 */
const ADD_MS = 4 * 60_000;

const hash = (v: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(v ?? null))
    .digest("hex");
const hashes = (o: Record<string, unknown>): Hashes =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, hash(v)]));
const hashAll = (o: Record<string, unknown>) =>
  hash(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const keyOf = (name: string) => name.toLowerCase();

const same = (h: Indexer, name: string) =>
  keyOf(h.definitionName ?? "") === keyOf(name) || keyOf(h.name) === keyOf(name);

/** What a user can change about an indexer in Prowlarr. Secret fields come back masked, so a new secret does not show. */
function settingsOf(h: Indexer): Hashes {
  const { name, enable, redirect, priority, appProfileId, downloadClientId } = h;
  return hashes({
    name,
    enable,
    redirect,
    priority,
    appProfileId,
    downloadClientId,
    tags: [...(h.tags ?? [])].sort((a, b) => a - b),
    ...Object.fromEntries(h.fields.filter((f) => f.type !== "info").map((f) => [`field ${f.name}`, f.value])),
  });
}

/** The settings that differ from `before`. One that only a newer definition has, or no longer has, is not a change. */
const changedSince = (before: Hashes, h: Indexer): string[] => {
  const now = settingsOf(h);
  return Object.keys(before).filter((k) => k in now && now[k] !== before[k]);
};

const setField = (r: Indexer, name: string, value: unknown) => {
  const f = r.fields.find((x) => x.name === name);
  if (f) f.value = value;
  else r.fields.push({ name, value });
};

/** Prowlarr quotes the address it tried, key included: take the addresses and every value from loge.yaml out. */
function withoutValues(text: string, fields: Record<string, unknown>): string {
  let t = redact(text.replace(/\bhttps?:\/\/[^\s\])'"]+/gi, "(address)"));
  const values = Object.values(fields)
    .filter((v) => typeof v === "string" || typeof v === "number")
    .map(String)
    .filter((v) => v.length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const v of values) t = t.replaceAll(v, "***").replaceAll(encodeURIComponent(v), "***");
  return t;
}

/**
 * Why Prowlarr did not take an indexer. It answers 400 with a list of problems for a site it cannot reach, too; only a
 * wrong field is named there (`propertyName`). So only that counts as rejected, the rest may work another day.
 */
function failure(e: unknown, w: Wanted): Omit<Failure, "at"> {
  const fields = hashAll(w.fields);
  const text = (s: string, max: number) => {
    const t = withoutValues(s, w.fields).replace(/\s+/g, " ").trim();
    return t.length > max ? `${t.slice(0, max)}…` : t;
  };
  if (e instanceof HttpError && e.status === 400) {
    try {
      const list = JSON.parse(e.body) as { propertyName?: string; errorMessage?: string }[];
      const named = list.filter((x) => x.propertyName);
      if (named.length) {
        const why = named.map((x) => `${x.propertyName?.replace(/^./, (c) => c.toLowerCase())}: ${x.errorMessage}`);
        return { fields, rejected: true, why: text(why.join("; "), 300) };
      }
      const first = list.map((x) => x.errorMessage ?? "").join("; ");
      if (first) return { fields, why: text(first, 160) };
    } catch {}
  }
  return { fields, why: text(e instanceof Error ? e.message : String(e), 160) };
}

class Unlisted extends Error {
  constructor() {
    super("not in Prowlarr's catalog");
  }
}

/** Prowlarr reached the site, and the site did not accept the account. */
const aboutAccount = (why = "") => /credential|api ?key|passkey|cookie|captcha|log ?in|unauthori[sz]ed/i.test(why);

/**
 * The user's own indexers, picked by Prowlarr definition name, tried four at a time (Prowlarr tests each when it is
 * saved). A Cloudflare-protected one is retried via FlareSolverr. Public sites come and go: one that cannot be added is
 * left out and tried again a day later, as long as others work.
 */
export async function indexers(ctx: Ctx): Promise<Outcome> {
  const wanted = new Map<string, Wanted>();
  for (const i of ctx.config.sources.indexers) {
    const w = typeof i === "string" ? { name: i, fields: {} } : i;
    if (!wanted.has(keyOf(w.name))) wanted.set(keyOf(w.name), w);
  }
  const known = ctx.store.get<Record<string, Known>>("prowlarr.added") ?? {};
  const failed = ctx.store.get<Record<string, Failure>>("prowlarr.failed") ?? {};
  // up to 0.1.0: only the time, by name
  const old = ctx.store.get<Record<string, number>>("prowlarr.unreachable");
  for (const [name, at] of Object.entries(old ?? {})) failed[keyOf(name)] ??= { at };
  for (const k of Object.keys(failed)) if (!wanted.has(k)) delete failed[k];
  const save = () => {
    ctx.store.set("prowlarr.added", known);
    ctx.store.set("prowlarr.failed", failed);
    if (old) ctx.store.set("prowlarr.unreachable", undefined);
  };
  if (!wanted.size && !Object.keys(known).length) {
    if (old || Object.keys(ctx.store.get<object>("prowlarr.failed") ?? {}).length) save();
    return ok("none configured (sources.indexers)");
  }

  const c = arrClient(ctx, "prowlarr");
  const have = await c.get<Indexer[]>("/indexer");
  const ofLoge = (k: Known | undefined) =>
    k?.loge && have.find((h) => h.id === k.loge?.id && (h.added ?? "") === k.loge?.added);
  // both read before the first try, so that a Prowlarr that fails here fails the step and not each indexer
  let schema: Indexer[] = [];
  let profile = 1;

  // the config may name the same indexer another way now (its title instead of its id, from an imported preset)
  for (const [key, w] of wanted) {
    if (known[key]?.loge) continue;
    const before = Object.keys(known).find((k) => {
      const h = wanted.has(k) ? undefined : ofLoge(known[k]);
      return h && same(h, w.name);
    });
    if (before) {
      // also keeps it from being removed below under its old name
      known[key] = known[before] as Known;
      delete known[before];
    }
  }

  /** the lines a user should read, and what each Apply says about the rest */
  const notes: string[] = [];
  const tries: (() => Promise<void>)[] = [];
  const changes: string[] = [];
  let present = 0;
  let missing = 0;
  let added = 0;
  const tried = new Set<string>();
  const attempt = async (key: string, w: Wanted, run: () => Promise<void>) => {
    try {
      await run();
      delete failed[key];
    } catch (e) {
      const f = failure(e, w);
      const sent = failed[key]?.sent ? { sent: true } : {};
      failed[key] = { at: Date.now(), ...f, ...sent, ...(e instanceof Unlisted ? { unlisted: true } : {}) };
      tried.add(key);
      console.log(`prowlarr: ${w.name}: ${withoutValues(e instanceof Error ? e.message : String(e), w.fields)}`);
    }
    save();
  };
  const due = (key: string, w: Wanted) => {
    const f = failed[key];
    // `sent` without a reason: Loge ended before the answer came
    if (!f || f.unlisted || (f.sent && !f.why)) return true;
    if (f.fields !== undefined && f.fields !== hashAll(w.fields)) return true;
    return !f.rejected && Date.now() - f.at >= RETRY_AFTER_MS;
  };

  /** Noted before it goes out: neither the wait nor Loge itself may last until the answer. */
  const send = async (key: string, w: Wanted, r: Indexer) => {
    failed[key] = { at: Date.now(), fields: hashAll(w.fields), sent: true };
    save();
    return c.post<Indexer>("/indexer", r, ADD_MS).catch((e: unknown) => {
      if (e instanceof HttpError) delete failed[key]?.sent;
      throw e;
    });
  };

  const add = async (key: string, w: Wanted) => {
    const t = schema.find((s) => same(s, w.name));
    if (!t) throw new Unlisted();
    const r: Indexer = structuredClone(t);
    r.enable = true;
    r.appProfileId = profile;
    for (const [k, v] of Object.entries(w.fields)) setField(r, k, v);
    let via = "";
    const made = await send(key, w, r).catch(async (e: unknown) => {
      if (!/cloudflare|flaresolverr|403|challenge/i.test(e instanceof Error ? e.message : String(e))) throw e;
      r.tags = [...(r.tags ?? []), await tagId(ctx, "prowlarr", "flaresolverr")];
      via = " (via FlareSolverr)";
      return send(key, w, r);
    });
    known[key] = {
      fields: hashes(w.fields),
      // without both it could not be told apart later, and counts as not Loge's
      ...(made.id && made.added ? { loge: { id: made.id, added: made.added, settings: settingsOf(made) } } : {}),
    };
    added++;
    changes.push(`added ${t.name}${via}`);
  };

  /** Send the fields that changed in loge.yaml, unless the user has changed the same ones in Prowlarr. */
  const update = async (w: Wanted, k: Known, loge: NonNullable<Known["loge"]>, cur: Indexer) => {
    const r = structuredClone(cur);
    const want = hashes(w.fields);
    const now = settingsOf(cur);
    const names = [...new Set([...Object.keys(want), ...Object.keys(k.fields)])].filter((n) => want[n] !== k.fields[n]);
    const send: string[] = [];
    for (const n of names) {
      const s = `field ${n}`;
      let value = w.fields[n];
      // no longer in loge.yaml: back to what the catalog has
      if (!(n in want))
        value = schema
          .find((x) => x.definitionName === cur.definitionName && x.implementation === cur.implementation)
          ?.fields.find((f) => f.name === n)?.value;
      if (s in now && now[s] === hash(value)) continue; // the user has set it there already
      if (s in now && s in loge.settings && now[s] !== loge.settings[s]) {
        k.fields = want;
        notes.push(`${w.name}: the new fields were not sent, because ${n} was changed in Prowlarr`);
        return;
      }
      setField(r, n, value);
      send.push(s);
    }
    if (send.length) {
      const after = settingsOf(await c.put<Indexer>(`/indexer/${cur.id}`, r));
      // only these: another setting the user changed must still count as changed
      for (const s of send) if (after[s]) loge.settings[s] = after[s];
      changes.push(`updated ${cur.name}`);
    }
    k.fields = want;
  };

  for (const [key, w] of wanted) {
    let k = known[key];
    const mine = ofLoge(k);
    if (k?.loge && !mine) {
      delete known[key]; // deleted in Prowlarr, or another Prowlarr
      k = undefined;
    }
    const cur = mine ?? have.find((h) => same(h, w.name));
    if (!cur) {
      delete known[key];
      missing++;
      if (due(key, w)) tries.push(() => attempt(key, w, () => add(key, w)));
      continue;
    }
    present++;
    if (!k) {
      // there already, from the user or an older Loge: which of the two cannot be told, so it is not Loge's to change
      known[key] = { fields: hashes(w.fields) };
      if (failed[key]?.sent)
        notes.push(
          `${w.name} is in Prowlarr, but Loge had no answer when it sent it there and cannot tell whether this is that one, so it leaves it alone. For it to follow Sources, delete it in Prowlarr and Apply again`,
        );
      delete failed[key];
    } else if (hashAll(hashes(w.fields)) === hashAll(k.fields)) delete failed[key];
    else if (k.loge) {
      const { loge } = k;
      if (due(key, w)) tries.push(() => attempt(key, w, () => update(w, k, loge, cur)));
    } else {
      k.fields = hashes(w.fields);
      notes.push(
        `${w.name}: the new fields were not sent, because Loge has no record of adding it. Change them in Prowlarr, or delete it there and Apply again`,
      );
    }
  }
  save();
  if (tries.length) {
    schema = await c.get<Indexer[]>("/indexer/schema");
    // an adopted Prowlarr may no longer have profile 1
    profile = (await c.get<{ id: number }[]>("/appprofile"))[0]?.id ?? 1;
  }
  for (let i = 0; i < tries.length; i += 4) await Promise.all(tries.slice(i, i + 4).map((run) => run()));

  // unticked on Sources
  const stuck: string[] = [];
  for (const [key, k] of Object.entries(known)) {
    if (wanted.has(key)) continue;
    const cur = ofLoge(k);
    if (cur && k.loge) {
      const changed = changedSince(k.loge.settings, cur);
      if (changed.length)
        notes.push(
          `${cur.name} stays in Prowlarr although it is unticked: it was changed there (${changed.map((x) => x.replace(/^field /, "")).join(", ")})`,
        );
      else {
        try {
          await c.del(`/indexer/${cur.id}`);
          changes.push(`removed ${cur.name}`);
        } catch (e) {
          console.log(`prowlarr: could not remove ${cur.name}: ${(e as Error).message}`);
          stuck.push(key);
          continue;
        }
      }
    } else if (!k.loge) {
      const theirs = have.find((h) => same(h, key));
      if (theirs && ![...wanted.values()].some((w) => same(theirs, w.name)))
        notes.push(`${theirs.name} stays in Prowlarr although it is unticked: Loge has no record of adding it`);
    }
    delete known[key];
    save();
  }

  if (changes.length) await c.post("/command", { name: "ApplicationIndexerSync" });

  const names = (keys: string[]) => keys.map((k) => wanted.get(k)?.name ?? k).join(", ");
  const open = Object.entries(failed);
  /** worth a line of its own: a field is wrong, or the user typed fields that could be */
  const explain = ([k, f]: [string, Failure]) =>
    !!f.why && (f.rejected || f.unlisted || aboutAccount(f.why) || !!Object.keys(wanted.get(k)?.fields ?? {}).length);
  const refused = open.filter(explain);
  for (const [k, f] of refused)
    notes.push(
      `${names([k])}: ${f.why} (${f.unlisted ? "tried again with every Apply" : f.rejected ? "tried again once its fields are changed on Sources" : "tried again within a day, or once its fields are changed on Sources"})`,
    );
  const quiet = open.filter((x) => !explain(x)).map(([k]) => k);
  const now = quiet.filter((k) => tried.has(k));
  const later = quiet.filter((k) => !tried.has(k));

  if (stuck.length)
    throw new Error(`Prowlarr did not remove ${stuck.length} unticked indexer(s); the next Apply tries again`);
  const working = present + added;
  if (!working && missing && (tried.size || refused.length)) {
    const why = open.map(([k, f]) => `${names([k])}: ${f.why ?? "not reachable"}`);
    throw new Error(`no indexer could be added: ${why.join("; ")}`);
  }
  const detail = [
    ...(changes.length ? [changes.join(", ")] : [`${working} present`]),
    ...(now.length ? [`left out for now (not reachable, tried again within a day): ${names(now)}`] : []),
    ...(later.length ? [`${later.length} not reachable lately, tried again within a day`] : []),
  ].join("; ");
  const all = `${detail}${changes.length || !wanted.size ? "" : await synced(ctx)}`;
  const line = notes.length ? `${WARNING}${notes.join("; ")} (${all})` : all;
  return changes.length ? done(line) : ok(line);
}

/**
 * How many indexers reached Sonarr/Radarr. Prowlarr skips an indexer for an app when it returns nothing in that app's
 * categories (or rate-limits the test), so fewer is not a wiring error; it is shown, not failed.
 */
async function synced(ctx: Ctx): Promise<string> {
  if (!ctx.config.plugins.includes("downloads")) return "";
  const parts: string[] = [];
  for (const app of arrApps(ctx.config.content)) {
    const list = await arrClient(ctx, app).get<{ name: string }[]>("/indexer");
    parts.push(`${app} ${list.filter((i) => i.name.endsWith("(Prowlarr)")).length}`);
  }
  return ` (synced: ${parts.join(", ")})`;
}
