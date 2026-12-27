import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, isSessionExpired, setSessionLostHandler } from "../player/src/lib/api.ts";
import { isOffline } from "../player/src/lib/errors.ts";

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

  it("ends a request when its page is left or its time is over, also without AbortSignal.any", async () => {
    vi.stubGlobal("AbortSignal", { timeout: AbortSignal.timeout.bind(AbortSignal) });
    let signal: AbortSignal | undefined;
    const fetch = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
      signal = init?.signal ?? undefined;
      signal?.throwIfAborted();
      return new Promise((_, no) => signal?.addEventListener("abort", () => no(signal?.reason)));
    });
    vi.stubGlobal("fetch", fetch);
    // the page's own end is not a failed connection
    const page = new AbortController();
    const left = api.me({ signal: page.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(signal?.aborted).toBe(false);
    page.abort(new Error("left"));
    expect(await left).toEqual(new Error("left"));
    // left before it began
    await expect(api.me({ signal: page.signal })).rejects.toThrow("left");
    expect(await caught(api.me({ signal: new AbortController().signal, timeoutMs: 5 }))).toMatchObject({
      status: 0,
      code: "network",
    });
  });

  it("does not call a mistake of its own a missing connection", async () => {
    const fetch = vi.fn(async () => json(me));
    vi.stubGlobal("fetch", fetch);
    // what an older browser says about something it does not have
    vi.stubGlobal("AbortController", undefined);
    const err = await api.me({ signal: AbortSignal.timeout(1000) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(isOffline(err)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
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
