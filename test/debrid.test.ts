import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { checkDebrid, debridJobResult } from "../src/debrid.ts";
import { jobs } from "../src/plugins/index.ts";

const answer = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

describe("debrid key check", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("names a key the service rejects", async () => {
    vi.stubGlobal("fetch", answer(200, { status: "error", message: "Not logged in." }));
    const r = await checkDebrid("premiumize", "Premiumize", "bad");
    expect(r.ok).toBe(false);
    expect(r.detail).toBe(
      'Premiumize does not accept this key ("Not logged in"). Copy it again from your Premiumize account.',
    );
  });

  it("reports premium time, and an account whose premium ended", async () => {
    const year = Math.floor(Date.UTC(2030, 0, 2) / 1000);
    vi.stubGlobal("fetch", answer(200, { status: "success", premium_until: year }));
    expect(await checkDebrid("premiumize", "Premiumize", "good")).toEqual({
      ok: true,
      until: year,
      detail: "premium until 2030-01-02",
    });
    vi.stubGlobal("fetch", answer(200, { success: true, data: { premium_expires_at: "2020-05-01T00:00:00Z" } }));
    const r = await checkDebrid("torbox", "TorBox", "old");
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("premium ended on 2020-05-01");
  });

  it("does not block what it cannot check", async () => {
    expect((await checkDebrid("somethingelse", "Other", "k")).ok).toBeNull();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new Error("timeout"))),
    );
    expect((await checkDebrid("realdebrid", "Real-Debrid", "k")).ok).toBeNull();
    expect((await checkDebrid("realdebrid", "Real-Debrid", undefined)).ok).toBe(false);
  });

  it.each([
    ["premiumize", "Premiumize"],
    ["realdebrid", "Real-Debrid"],
    ["alldebrid", "AllDebrid"],
    ["torbox", "TorBox"],
    ["debridlink", "Debrid-Link"],
  ])("does not blame the key when %s is in trouble (#93)", async (provider, name) => {
    const page = "<html><title>503 Service Unavailable</title></html>";
    for (const [status, body, why] of [
      [503, page, "HTTP 503"],
      [503, '{"error":"maintenance"}', "HTTP 503"],
      [429, '{"error":"slow down"}', "too many requests"],
      [200, page, "no usable answer, HTTP 200"],
      [403, page, "no usable answer, HTTP 403"],
      [200, "null", "no usable answer, HTTP 200"],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(body, { status })),
      );
      const r = await checkDebrid(provider, name, "topsecretkey");
      expect(r).toEqual({ ok: null, detail: `${name} did not answer (${why}); the key was not checked` });
      expect(debridJobResult(r).status).toBe("skipped");
    }
    // an answer about the key still counts
    vi.stubGlobal("fetch", answer(401, { status: "error", success: false, message: "bad token" }));
    expect((await checkDebrid(provider, name, "k")).ok).toBe(false);
  });

  const future = new Date(Date.UTC(2030, 0, 2)).toISOString();
  const futureS = Math.floor(Date.UTC(2030, 0, 2) / 1000);
  const accounts: [string, string, number, unknown, unknown][] = [
    // provider, name, HTTP status, premium answer, free answer
    [
      "realdebrid",
      "Real-Debrid",
      200,
      { type: "premium", expiration: future },
      { type: "free", premium: 0, expiration: null },
    ],
    [
      "alldebrid",
      "AllDebrid",
      200,
      { status: "success", data: { user: { isPremium: true, premiumUntil: futureS } } },
      { status: "success", data: { user: { isPremium: false, premiumUntil: 0 } } },
    ],
    [
      "premiumize",
      "Premiumize",
      200,
      { status: "success", premium_until: futureS },
      { status: "success", premium_until: false },
    ],
    [
      "torbox",
      "TorBox",
      200,
      { success: true, data: { plan: 2, premium_expires_at: future } },
      { success: true, data: { plan: 0, premium_expires_at: null } },
    ],
    [
      "debridlink",
      "Debrid-Link",
      200,
      { success: true, value: { accountType: 1, premiumLeft: 86_400 * 30 } },
      { success: true, value: { accountType: 0, premiumLeft: 0 } },
    ],
  ];

  it.each(accounts)("tells a premium %s account from a free one", async (provider, name, status, premium, free) => {
    vi.stubGlobal("fetch", answer(status, premium));
    const p = await checkDebrid(provider, name, "k");
    expect(p.ok).toBe(true);
    expect(p.detail).toMatch(/^premium until \d{4}-\d{2}-\d{2}$/);
    vi.stubGlobal("fetch", answer(status, free));
    expect(await checkDebrid(provider, name, "k")).toEqual({
      ok: false,
      detail: `${name} accepts the key, but the account has no premium. Streams and downloads need a premium account.`,
    });
  });

  it("takes a Debrid-Link account type above free as premium even with no seconds left", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ success: true, value: { accountType: 2, premiumLeft: 0 } }))),
    );
    const r = await checkDebrid("debridlink", "Debrid-Link", "k");
    expect(r.ok).toBe(true);
    expect(r.detail).toBe("Debrid-Link accepts the key");
  });

  it("keeps the old answer when the service does not say whether the account has premium", async () => {
    vi.stubGlobal("fetch", answer(200, { success: true, data: {} }));
    expect(await checkDebrid("torbox", "TorBox", "k")).toEqual({ ok: true, detail: "TorBox accepts the key" });
  });

  it("reads a nested error message", async () => {
    vi.stubGlobal("fetch", answer(401, { success: false, error: { code: "BAD_TOKEN", message: "Invalid token." } }));
    const r = await checkDebrid("torbox", "TorBox", "bad");
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('("Invalid token")');
    expect(r.detail).not.toContain("[object Object]");
  });
});

describe("daily debrid account job", () => {
  const now = Date.UTC(2026, 10, 13, 6);
  const inDays = (d: number) => now / 1000 + d * 86_400;

  it("fails when the key is rejected or premium has ended", () => {
    const rejected = { ok: false, detail: "TorBox does not accept this key. Copy it again from your TorBox account." };
    expect(debridJobResult(rejected, now)).toEqual({ status: "failed", detail: rejected.detail });
    const ended = { ok: false, until: inDays(-2), detail: "TorBox accepts the key, but premium ended on 2026-11-11." };
    expect(debridJobResult(ended, now)).toEqual({ status: "failed", detail: ended.detail });
  });

  it("warns a week before premium ends, and stays quiet before that", () => {
    expect(debridJobResult({ ok: true, until: inDays(3), detail: "premium until 2026-11-16" }, now)).toEqual({
      status: "ok",
      detail: "warning: Premium ends in 3 days (2026-11-16); renew it to keep streaming",
    });
    expect(debridJobResult({ ok: true, until: inDays(60), detail: "premium until 2027-01-12" }, now)).toEqual({
      status: "ok",
      detail: "premium until 2027-01-12",
    });
  });

  it("skips a service it cannot check or that does not answer", () => {
    const r = debridJobResult({ ok: null, detail: "TorBox did not answer (timeout); the key was not checked" }, now);
    expect(r.status).toBe("skipped");
  });

  it("is only scheduled with a debrid account", () => {
    const base = { version: 1, storage: { media: "/m", downloads: "/m/dl" }, admin: { passwordFile: "/x" } };
    const ids = (raw: object) => jobs(parseConfig(raw)).map((j) => j.id);
    expect(ids(base)).not.toContain("debrid-account");
    const withDebrid = jobs(parseConfig({ ...base, sources: { debrid: { provider: "torbox" } } }));
    expect(withDebrid.find((j) => j.id === "debrid-account")).toMatchObject({ everyMinutes: 1440, needs: [] });
  });
});
