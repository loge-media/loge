// Loge's apps that are signed in (docs/player.md §2.4.1). An app holds a random token; the player keeps only its
// SHA-256, and the Jellyfin session behind it encrypted with a key made from the token and the session secret. So the
// file signs nobody in, not even together with settings.json. One process serves one household: the list is in memory,
// and the file is written with every sign-in and sign-out.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeDurable } from "../fsutil.ts";
import type { Device } from "./contracts.ts";
import type { Logger } from "./log.ts";
import { proofOf } from "./proof.ts";
import { createSealer } from "./seal.ts";
import { SESSION_MAX_AGE_MS, type Session, SessionSchema } from "./session.ts";

/** Tells our token from what a proxy in front may put into the same header, and is easy to spot where it leaked to. */
export const APP_TOKEN_PREFIX = "loge_app_";
const TOKEN = /^Bearer\s+(loge_app_\S*)\s*$/i;
const PURPOSE = "loge-app";
/** For one person; one more, and the device unused for longest is signed out. */
export const MAX_DEVICES = 30;
/** `lastUsedAt` goes to the file this often at most. */
const NOTE_EVERY_MS = 60 * 60_000;

/** The app's token in an `Authorization` header, or null when it holds something else (or nothing). */
export const appTokenOf = (header: string | undefined): string | null => TOKEN.exec(header ?? "")?.[1] ?? null;

const EntrySchema = z.object({
  id: z.string(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  userId: z.string(),
  name: z.string(),
  createdAt: z.number().int(),
  lastUsedAt: z.number().int(),
  sealed: z.string(),
});
type Entry = z.infer<typeof EntrySchema>;
const FileSchema = z.object({ version: z.literal(1), devices: z.array(EntrySchema) });

export interface AppSession {
  id: string;
  session: Session;
  /** aborted when the device is signed out or refused for now (`interrupt`), so a film that is running stops */
  ended: AbortSignal;
}

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");

export class AppDevices {
  readonly #file: string;
  readonly #now: () => number;
  readonly #secret: () => string | null;
  readonly #logger: Logger;
  readonly #gone: (id: string) => void;
  /** hash → entry */
  readonly #entries = new Map<string, Entry>();
  /** id → what was decrypted since the start */
  readonly #open = new Map<string, { session: Session; secret: string; end: AbortController }>();

  constructor(o: {
    dataDir: string;
    now: () => number;
    secret: () => string | null;
    logger: Logger;
    /** a device is signed out, for whatever reason */
    gone?: (id: string) => void;
  }) {
    this.#file = join(o.dataDir, "devices.json");
    this.#now = o.now;
    this.#secret = o.secret;
    this.#logger = o.logger;
    this.#gone = o.gone ?? (() => undefined);
    if (!existsSync(this.#file)) return;
    try {
      for (const e of FileSchema.parse(JSON.parse(readFileSync(this.#file, "utf8"))).devices)
        this.#entries.set(e.hash, e);
    } catch {
      this.#logger.warn("devices.ignored", { reason: "unreadable" });
    }
  }

  /** Signs a device in. The token is in the answer and nowhere else. */
  add(session: Session, name: string): { token: string; device: Device } {
    const secret = this.#secret();
    if (!secret) throw new Error("no settings yet");
    const now = this.#now();
    for (const e of [...this.#entries.values()]) if (this.#expired(e, now)) this.#drop(e);
    const own = this.#of(session.userId);
    for (const e of own.slice(MAX_DEVICES - 1)) this.#drop(e);
    const token = `${APP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const entry: Entry = {
      id: randomBytes(12).toString("base64url"),
      hash: hashOf(token),
      userId: session.userId,
      name,
      createdAt: now,
      lastUsedAt: now,
      sealed: this.#sealer(secret, token).seal(session),
    };
    this.#entries.set(entry.hash, entry);
    try {
      this.#write();
    } catch (e) {
      this.#entries.delete(entry.hash);
      throw e;
    }
    this.#open.set(entry.id, { session, secret, end: new AbortController() });
    return { token, device: this.#shown(entry, entry.id) };
  }

  /** The session behind a token; null for one that is unknown, signed out, too old or from an older session secret. */
  find(token: string): AppSession | null {
    const entry = this.#entries.get(hashOf(token));
    const secret = this.#secret();
    if (!entry || !secret) return null;
    const now = this.#now();
    if (this.#expired(entry, now)) {
      this.remove(entry.id);
      return null;
    }
    let open = this.#open.get(entry.id);
    if (open?.secret !== secret) {
      const parsed = SessionSchema.safeParse(this.#sealer(secret, token).unseal(entry.sealed));
      if (!parsed.success) return null;
      open = { session: parsed.data, secret, end: new AbortController() };
      this.#open.set(entry.id, open);
    }
    if (now - entry.lastUsedAt >= NOTE_EVERY_MS) {
      entry.lastUsedAt = now;
      this.#tryWrite("last-used");
    }
    return { id: entry.id, session: open.session, ended: open.end.signal };
  }

  /** Shows a device that this is the server it signed in to (proof.ts). Null for one that is not signed in here. */
  prove(id: string, origin: string, challenge: string): string | null {
    const entry = [...this.#entries.values()].find((e) => e.id === id);
    if (!entry || this.#expired(entry, this.#now())) return null;
    return proofOf(Buffer.from(entry.hash, "hex"), { origin, device: id, challenge });
  }

  /** The session of a device whose token was seen since the start, for a ticket made with it (tickets.ts). */
  opened(id: string): AppSession | null {
    const open = this.#open.get(id);
    if (!open || open.secret !== this.#secret()) return null;
    const entry = [...this.#entries.values()].find((e) => e.id === id);
    if (!entry || this.#expired(entry, this.#now())) {
      this.remove(id);
      return null;
    }
    return { id, session: open.session, ended: open.end.signal };
  }

  /** Ends what the device is loading. It stays signed in, and what it asks for next is a new start. */
  interrupt(id: string): void {
    const open = this.#open.get(id);
    if (!open) return;
    open.end.abort();
    open.end = new AbortController();
  }

  /** What Jellyfin said about the user since (session.ts). Only in memory: after a restart it is asked again. */
  update(id: string, session: Session): void {
    const open = this.#open.get(id);
    if (open) open.session = session;
  }

  list(userId: string, current?: string): Device[] {
    const now = this.#now();
    return this.#of(userId)
      .filter((e) => !this.#expired(e, now))
      .map((e) => this.#shown(e, current));
  }

  /**
   * Signs a device out, at once. With `userId` only one of theirs. The answer has its Jellyfin session where it is
   * known, to end that one too: without `saved` the file still has the device, and a restart would bring it back.
   */
  remove(id: string, userId?: string): { session: Session | null; saved: boolean } | null {
    const entry = [...this.#entries.values()].find((e) => e.id === id && (userId === undefined || e.userId === userId));
    if (!entry) return null;
    const session = this.#open.get(id)?.session ?? null;
    this.#drop(entry);
    return { session, saved: this.#tryWrite("signed-out") };
  }

  accounts(): Iterable<string> {
    return new Set([...this.#entries.values()].map((e) => e.userId));
  }

  /** Signs every device of these accounts out. Jellyfin has no session of theirs to end any more. */
  forget(ids: ReadonlySet<string>): void {
    const old = [...this.#entries.values()].filter((e) => ids.has(e.userId));
    for (const e of old) this.#drop(e);
    if (old.length) this.#tryWrite("account-gone");
  }

  #drop(e: Entry): void {
    this.#entries.delete(e.hash);
    this.#open.get(e.id)?.end.abort();
    this.#open.delete(e.id);
    this.#gone(e.id);
  }

  /** Last used first. */
  #of(userId: string): Entry[] {
    return [...this.#entries.values()].filter((e) => e.userId === userId).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  }

  #expired(e: Entry, now: number): boolean {
    return now - e.lastUsedAt > SESSION_MAX_AGE_MS;
  }

  #sealer(secret: string, token: string) {
    return createSealer(`${secret}\n${token}`, PURPOSE);
  }

  #shown(e: Entry, current?: string): Device {
    return { id: e.id, name: e.name, createdAt: e.createdAt, lastUsedAt: e.lastUsedAt, current: e.id === current };
  }

  #tryWrite(reason: string): boolean {
    try {
      this.#write();
      return true;
    } catch {
      this.#logger.warn("devices.not-written", { reason });
      return false;
    }
  }

  #write(): void {
    mkdirSync(join(this.#file, ".."), { recursive: true });
    const text = JSON.stringify({ version: 1, devices: [...this.#entries.values()] }, null, 2);
    writeDurable(this.#file, `${text}\n`, 0o600);
  }
}
