import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, isSessionExpired, setSessionLostHandler } from "../player/src/lib/api.ts";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const me = {
  userId: "0123456789abcdef0123456789abcdef",
  name: "Robin",
  isAdmin: false,
  panelUrl: null,
  requests: true,
  keep: true,
  profiles: false,
};

afterEach(() => {
  vi.unstubAllGlobals();
  setSessionLostHandler(undefined);
});

async function caught(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error("did not fail");
}

describe("player API client", () => {
  it("sends same-origin relative requests, JSON on writes, and parses the answer", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json(me));
    vi.stubGlobal("fetch", fetch);
    await expect(api.login({ username: "Robin", password: "" })).resolves.toEqual(me);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe("/api/auth/login");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("same-origin");
    expect(init?.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(JSON.parse(String(init?.body))).toEqual({ username: "Robin", password: "" });
  });

  it("reads the error code, retryAfter and upstream from the contract body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ error: "rate-limited", retryAfter: 900 }, 429)),
    );
    const err = await caught(api.login({ username: "Robin", password: "x" }));
    expect(err).toMatchObject({ status: 429, code: "rate-limited", retryAfter: 900 });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ error: "upstream-error", upstream: "seerr" }, 502)),
    );
    expect(await caught(api.myRequests())).toMatchObject({ code: "upstream-error", upstream: "seerr" });
  });

  it("falls back to the status and Retry-After when a proxy answered", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>busy</html>", { status: 429, headers: { "Retry-After": "30" } })),
    );
    expect(await caught(api.home())).toMatchObject({ code: "rate-limited", retryAfter: 30 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 504 })),
    );
    expect((await caught(api.home())).code).toBe("upstream-timeout");
  });

  it("calls an answer that breaks the contract bad-response, and no answer network", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ userId: 42 })),
    );
    expect((await caught(api.me())).code).toBe("bad-response");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    expect(await caught(api.me())).toMatchObject({ status: 0, code: "network" });
  });

  it("reports a lost session, but not a wrong password", async () => {
    const lost = vi.fn();
    setSessionLostHandler(lost);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ error: "invalid-credentials" }, 401)),
    );
    const wrong = await caught(api.login({ username: "Robin", password: "nope" }));
    expect(isSessionExpired(wrong)).toBe(false);
    expect(lost).not.toHaveBeenCalled();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ error: "unauthorized" }, 401)),
    );
    const gone = await caught(api.home());
    expect(isSessionExpired(gone)).toBe(true);
    expect(lost).toHaveBeenCalledOnce();

    // nobody has asked for this one yet
    expect(isSessionExpired(await caught(api.library("films", "added", 0, { ahead: true })))).toBe(true);
    expect(lost).toHaveBeenCalledOnce();
  });

  it("encodes ids and queries into the path", async () => {
    const fetch = vi.fn(async (_url: string) => json({ library: [], catalog: [] }));
    vi.stubGlobal("fetch", fetch);
    await api.search("a&b c");
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/search?q=a%26b%20c");
  });
});
