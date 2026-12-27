// What a user searched for and really used, for the empty search field (docs/player.md, "Search"). Kept here and not in
// the browser: it belongs to the account, so nobody else at the same device finds it, and it is there on every device.
// The file has the words as they were typed; they are sent to nobody and never logged.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeDurable } from "../fsutil.ts";
import type { SearchHistory } from "./contracts.ts";
import { fold } from "./title-match.ts";

const EntrySchema = z.object({ q: z.string().min(1), at: z.number() });
type Entry = z.infer<typeof EntrySchema>;
const StoredSchema = z.object({ version: z.literal(1), users: z.record(z.string(), z.array(z.unknown())) });

export const MAX_SEARCHES = 10;
/** After this long a search is forgotten. */
const KEEP_MS = 180 * 24 * 3600_000;

/** The same for "Über" and "uber": such a search is in the list once, as it was typed last. */
const idOf = (q: string): string =>
  createHash("sha256")
    .update(fold(q) || q)
    .digest("hex")
    .slice(0, 16);

export class SearchHistoryStore {
  readonly #file: string;
  readonly #now: () => number;
  readonly #failed: (reason: string) => void;
  #users: Map<string, Entry[]> | null = null;

  constructor(dataDir: string, now: () => number, failed: (reason: string) => void) {
    this.#file = join(dataDir, "search-history.json");
    this.#now = now;
    this.#failed = failed;
  }

  #all(): Map<string, Entry[]> {
    if (this.#users) return this.#users;
    this.#users = new Map();
    try {
      if (existsSync(this.#file)) {
        const { users } = StoredSchema.parse(JSON.parse(readFileSync(this.#file, "utf8")));
        for (const [user, list] of Object.entries(users)) {
          // one broken entry costs only itself
          const entries = list.flatMap((x) => EntrySchema.safeParse(x).data ?? []);
          this.#users.set(user, entries.slice(0, MAX_SEARCHES));
        }
      }
    } catch {
      // Without it the list starts empty; written anew with the next search.
    }
    return this.#users;
  }

  #fresh(userId: string): Entry[] {
    const since = this.#now() - KEEP_MS;
    return (this.#all().get(userId) ?? []).filter((x) => x.at > since);
  }

  /** Last first. */
  of(userId: string): SearchHistory {
    return { searches: this.#fresh(userId).map(({ q }) => ({ id: idOf(q), q })) };
  }

  add(userId: string, q: string): void {
    const others = this.#fresh(userId).filter((x) => idOf(x.q) !== idOf(q));
    this.#set(userId, [{ q, at: this.#now() }, ...others].slice(0, MAX_SEARCHES));
  }

  remove(userId: string, id: string): void {
    this.#set(
      userId,
      this.#fresh(userId).filter((x) => idOf(x.q) !== id),
    );
  }

  clear(userId: string): void {
    this.#set(userId, []);
  }

  accounts(): Iterable<string> {
    return this.#all().keys();
  }

  forget(ids: ReadonlySet<string>): void {
    const users = this.#all();
    const old = [...users.keys()].filter((id) => ids.has(id));
    for (const id of old) users.delete(id);
    if (old.length) this.#save();
  }

  #set(userId: string, entries: Entry[]): void {
    const users = this.#all();
    users.set(userId, entries);
    for (const user of [...users.keys()]) {
      const left = this.#fresh(user);
      if (left.length > 0) users.set(user, left);
      else users.delete(user);
    }
    this.#save();
  }

  #save(): void {
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      writeDurable(this.#file, JSON.stringify({ version: 1, users: Object.fromEntries(this.#all()) }), 0o600);
    } catch (err) {
      this.#failed((err as Error).message);
    }
  }
}
