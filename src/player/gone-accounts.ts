// What the player keeps for an account goes with the account. The controller brings Jellyfin's accounts every few minutes
// (src/wire/history.ts); nobody tells the player when one is deleted, so what it has is held against that list.

/** Something that keeps data for each account. */
export interface AccountStore {
  /** the ids it has something for */
  accounts(): Iterable<string>;
  forget(ids: ReadonlySet<string>): void;
}

export class GoneAccounts {
  readonly #stores: () => readonly AccountStore[];
  /** had something here, but was not in the last list */
  #missing: ReadonlySet<string> = new Set();

  constructor(stores: () => readonly AccountStore[]) {
    this.#stores = stores;
  }

  /**
   * Jellyfin's accounts, all of them, asked for anew each time. Only one that two lists in a row do not have is gone: it
   * may have been made, and have signed in, while the first was on its way. None at all is no answer.
   */
  listed(ids: readonly string[]): void {
    if (!ids.length) return;
    const stores = this.#stores();
    const there = new Set(ids);
    const missing = new Set<string>();
    for (const store of stores) for (const id of store.accounts()) if (!there.has(id)) missing.add(id);
    const gone = new Set([...missing].filter((id) => this.#missing.has(id)));
    this.#missing = missing;
    if (gone.size) for (const store of stores) store.forget(gone);
  }
}
