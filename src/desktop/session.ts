// Signing in without a password: Loge Desktop has one account, and whoever may run programs as this user may use it.
// The launcher fetches a one-time ticket over the control socket and opens the browser with it.
import { randomBytes } from "node:crypto";
import type { PanelAuth } from "../panel/auth.ts";
import { password, type Store } from "../secrets.ts";

const TICKET_MS = 60_000;
/** The account's password: made up, used by redeem() only. The panel takes no password sign-in in this edition. */
const PASSWORD = "panel.pass";

export function createSessions(o: { auth: PanelAuth; store: Store; user: string; now?: () => number }) {
  const now = o.now ?? Date.now;
  const tickets = new Map<string, number>();
  const pass = () => o.store.secret(PASSWORD, () => password(32));
  return {
    /** Create the account on the first start, before anybody can reach the panel. */
    async ensureAccount(host: string): Promise<void> {
      if (!o.auth.hasAdmin()) await o.auth.createAdmin(o.user, pass(), new Headers({ host }));
    },
    issue(): string {
      for (const [t, until] of tickets) if (until < now()) tickets.delete(t);
      const t = randomBytes(24).toString("base64url");
      tickets.set(t, now() + TICKET_MS);
      return t;
    },
    async redeem(ticket: string, request: Headers): Promise<Headers | undefined> {
      const until = tickets.get(ticket);
      tickets.delete(ticket);
      if (until === undefined || until < now()) return undefined;
      const { headers } = await o.auth.auth.api.signInUsername({
        body: { username: o.user, password: pass() },
        headers: request,
        returnHeaders: true,
      });
      return headers;
    },
  };
}
