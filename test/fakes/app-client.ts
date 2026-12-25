// An app as docs/player.md §2.4.3 asks for it, no more than what decides where its token goes. The tests play every kind
// of stranger against it; for the native apps it is the example to compare with.
import { randomBytes } from "node:crypto";
import type { Address, Addresses, AppSignIn, Health, Proof } from "../../src/player/contracts.ts";
import { proofKey, proofOf } from "../../src/player/proof.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export class AppClient {
  readonly #fetch: Fetch;
  readonly #waitMs: number;
  #token = "";
  #device = "";
  serverId = "";
  /** as the server said it, best first */
  addresses: Address[] = [];
  /** where the token goes now; null while no address is known to be the server's */
  current: string | null = null;

  constructor(doFetch: Fetch = fetch, waitMs = 1_000) {
    this.#fetch = doFetch;
    this.#waitMs = waitMs;
  }

  /** The person picked this address. */
  async signIn(origin: string, username: string, password: string): Promise<void> {
    this.serverId = (await this.#health(origin))?.serverId ?? "";
    const got = (await (
      await this.#post(origin, "/api/auth/login", { client: "app", device: "Dora's phone", username, password })
    ).json()) as AppSignIn;
    this.#token = got.token;
    this.#device = got.device.id;
    this.current = origin;
    await this.learn();
  }

  /** The list, from the address in use. */
  async learn(): Promise<void> {
    const res = await this.get("/api/addresses");
    const got = res.ok ? ((await res.json()) as Addresses) : null;
    if (got?.serverId === this.serverId) this.addresses = got.addresses;
  }

  /** After the app's start, a change of network, or an address that no longer answers. `found`: from the search at home. */
  async look(found: string[] = []): Promise<string | null> {
    this.current = null;
    const all = [...this.addresses.map((a) => a.url), ...found].filter(
      // https only from the list; http to a home network only, also when something else is in the list
      (url) => url.startsWith("http://") || this.addresses.some((a) => a.url === url),
    );
    const good = await Promise.all(all.map((url) => this.#isOurs(url).catch(() => false)));
    this.current = all.find((_, i) => good[i]) ?? null;
    return this.current;
  }

  get(path: string): Promise<Response> {
    if (!this.current) throw new Error("no address");
    return this.#fetch(`${this.current}${path}`, {
      headers: { Authorization: `Bearer ${this.#token}` },
      redirect: "manual",
    });
  }

  async #isOurs(origin: string): Promise<boolean> {
    if ((await this.#health(origin))?.serverId !== this.serverId) return false;
    if (origin.startsWith("https://")) return true;
    const challenge = randomBytes(32).toString("base64url");
    const res = await this.#post(origin, "/api/auth/proof", { device: this.#device, challenge });
    if (res.status !== 200) return false;
    const want = proofOf(proofKey(this.#token), { origin, device: this.#device, challenge });
    return ((await res.json()) as Proof).proof === want;
  }

  async #health(origin: string): Promise<Health | null> {
    const res = await this.#fetch(`${origin}/api/health`, { redirect: "manual", signal: this.#wait() });
    return res.status === 200 || res.status === 503 ? ((await res.json()) as Health) : null;
  }

  #post(origin: string, path: string, body: unknown): Promise<Response> {
    return this.#fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: this.#wait(),
    });
  }

  #wait = () => AbortSignal.timeout(this.#waitMs);
}
