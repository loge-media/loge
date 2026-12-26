// Requests through Seerr: the user Seerr acts as always comes from the mapping (never from the browser, never empty),
// a household member without a Seerr user is handled by `requests.newRequesters`, and only one's own pending
// requests can be withdrawn.
import { describe, expect, it } from "vitest";
import {
  CreatedRequestSchema,
  MyRequestsSchema,
  RequestSearchSchema,
  TvSeasonsSchema,
} from "../src/player/contracts.ts";
import { AUTO_APPROVE_BITS, requestState } from "../src/player/seerr.ts";
import { harness, USERS } from "./fakes/jellyfin.ts";

const apiCalls = (h: ReturnType<typeof harness>) => h.seerr.calls.filter((c) => !c.path.startsWith("/api/v1/user"));

describe("requests", () => {
  it("acts as the Seerr user linked to the Jellyfin user, whatever the browser sends", async () => {
    const h = harness();
    const cookie = await h.login("ben");
    const res = await h.request("/api/requests/search?q=invented", {
      headers: { Cookie: cookie, "X-API-User": "7", "X-Api-Key": "x" },
    });
    expect(res.status).toBe(200);
    const body = RequestSearchSchema.parse(await res.json());
    expect(body.results.map((r) => [r.mediaType, r.tmdbId, r.availability])).toEqual([
      ["movie", 1001, "unknown"],
      ["movie", 1002, "available"],
      ["tv", 2001, "partial"],
    ]);
    expect(body.results[0]?.poster).toBe("/api/requests/image/w342/abcdefghij1.jpg");
    expect(body.results[1]?.libraryId).toBe("1".repeat(32));
    expect(body.results[2]).toMatchObject({ title: "Invented Show", year: 2018 });
    const search = h.seerr.calls.find((c) => c.path === "/api/v1/search");
    expect(search?.apiUser).toBe("1");
    expect(search?.query.get("query")).toBe("invented");
    expect(JSON.stringify(body)).not.toContain("seerr.test");
  });

  it("never sends an empty X-API-User; user lookups use the key alone", async () => {
    const h = harness();
    const cookie = await h.login("ben");
    await h.get("/api/requests/search?q=invented", cookie);
    await h.get("/api/requests/mine", cookie);
    for (const c of h.seerr.calls) {
      if (c.path.startsWith("/api/v1/user")) expect(c.apiUser).toBeNull();
      else expect(c.apiUser).toMatch(/^[1-9][0-9]*$/);
    }
  });

  it("mode admin: no Seerr user means no call on anyone's behalf (fail closed)", async () => {
    const h = harness({ requests: { newRequesters: "admin" } });
    const cookie = await h.login("ada");
    const res = await h.post("/api/requests", { mediaType: "movie", tmdbId: 1001 }, cookie);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "request-refused", upstream: "seerr", detail: "no-requester" });
    expect((await h.get("/api/requests/search?q=invented", cookie)).status).toBe(422);
    expect(await (await h.get("/api/requests/mine", cookie)).json()).toEqual({ requests: [] });
    expect(apiCalls(h)).toEqual([]);
    expect(h.seerr.calls.some((c) => c.path.includes("import"))).toBe(false);
  });

  it("mode import: imports the member from Jellyfin, then requests as them (pending)", async () => {
    const h = harness();
    const cookie = await h.login("ada");
    const res = await h.post("/api/requests", { mediaType: "movie", tmdbId: 1003 }, cookie);
    expect(res.status).toBe(200);
    const { request } = CreatedRequestSchema.parse(await res.json());
    expect(request).toMatchObject({ state: "pending", canCancel: true });
    const imp = h.seerr.calls.find((c) => c.path === "/api/v1/user/import-from-jellyfin");
    expect(JSON.parse(imp?.body ?? "{}")).toEqual({ jellyfinUserIds: ["a".repeat(32)] });
    const created = h.seerr.calls.find((c) => c.path === "/api/v1/request" && c.method === "POST");
    expect(created?.apiUser).toBe("10");
    expect(JSON.parse(created?.body ?? "{}")).toEqual({ mediaType: "movie", mediaId: 1003 });
    expect(h.seerr.permissionsSet).toEqual([]);

    // The mapping is kept: a second request imports nobody.
    await h.post("/api/requests", { mediaType: "tv", tmdbId: 2001, seasons: [1, 2] }, cookie);
    expect(h.seerr.calls.filter((c) => c.path.includes("import"))).toHaveLength(1);
    const tv = h.seerr.calls.filter((c) => c.path === "/api/v1/request" && c.method === "POST").at(-1);
    expect(JSON.parse(tv?.body ?? "{}")).toEqual({ mediaType: "tv", mediaId: 2001, seasons: [1, 2] });
  });

  it("mode auto: imports and gives the auto-approve permissions", async () => {
    const h = harness({ requests: { newRequesters: "auto" } });
    const cookie = await h.login("ada");
    expect((await h.post("/api/requests", { mediaType: "movie", tmdbId: 1003 }, cookie)).status).toBe(200);
    expect(h.seerr.permissionsSet).toEqual([{ id: 10, permissions: 32 | AUTO_APPROVE_BITS }]);
  });

  it("mode auto: a profile that is to ask first is not approved, one that gets titles at once is", async () => {
    const profile = { userId: USERS.ada.id, name: "ada", lock: "password" as const, requests: true };
    for (const keep of [false, true]) {
      const h = harness({ requests: { newRequesters: "auto" }, profiles: [{ ...profile, keep }] });
      const cookie = await h.login("ada");
      expect((await h.post("/api/requests", { mediaType: "movie", tmdbId: 1003 }, cookie)).status).toBe(200);
      expect(h.seerr.permissionsSet).toEqual(keep ? [{ id: 10, permissions: 32 | AUTO_APPROVE_BITS }] : []);
    }
  });

  it("mode auto: adds the bits to the permissions the user has, never replaces them", async () => {
    const h = harness({ requests: { newRequesters: "auto" } });
    const cookie = await h.login("ada");
    // The player looks Ada up once and finds nobody; then an admin links her in Seerr with permissions of her own.
    expect(await (await h.get("/api/requests/mine", cookie)).json()).toEqual({ requests: [] });
    h.seerr.linkAda(20, 32 | 2048);
    // Seerr's import skips a user who exists and answers []; the player finds her again and keeps what she had.
    expect((await h.post("/api/requests", { mediaType: "movie", tmdbId: 1003 }, cookie)).status).toBe(200);
    expect(h.seerr.permissionsSet).toEqual([{ id: 20, permissions: 32 | 2048 | AUTO_APPROVE_BITS }]);
    const created = h.seerr.calls.find((c) => c.path === "/api/v1/request" && c.method === "POST");
    expect(created?.apiUser).toBe("20");
  });

  it("mode auto: grants nothing to a Seerr user linked to someone else", async () => {
    const h = harness({ requests: { newRequesters: "auto" } });
    const cookie = await h.login("ada");
    // A Seerr that answers the import with a user of another Jellyfin id.
    const origFetch = h.seerr.app.fetch;
    h.seerr.app.fetch = (req: Request, ...rest: unknown[]) =>
      new URL(req.url).pathname === "/api/v1/user/import-from-jellyfin"
        ? Promise.resolve(Response.json([{ id: 1, jellyfinUserId: "b".repeat(32), permissions: 2 }], { status: 201 }))
        : (origFetch as (r: Request, ...x: unknown[]) => Promise<Response>)(req, ...rest);
    const res = await h.post("/api/requests", { mediaType: "movie", tmdbId: 1003 }, cookie);
    expect(res.status).toBe(422);
    expect(h.seerr.permissionsSet).toEqual([]);
    expect(h.seerr.calls.some((c) => c.path === "/api/v1/request" && c.method === "POST")).toBe(false);
  });

  it("imports a member once, however many first requests arrive together", async () => {
    const h = harness();
    const cookie = await h.login("ada");
    const all = await Promise.all(
      [1003, 1004, 1005].map((tmdbId) => h.post("/api/requests", { mediaType: "movie", tmdbId }, cookie)),
    );
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(h.seerr.calls.filter((c) => c.path.includes("import"))).toHaveLength(1);
    expect(new Set(h.seerr.calls.filter((c) => c.path === "/api/v1/request").map((c) => c.apiUser))).toEqual(
      new Set(["10"]),
    );
  });

  it("does not keep 'no Seerr user' for long: someone linked meanwhile is found after 15 seconds", async () => {
    const h = harness({ requests: { newRequesters: "admin" } });
    const cookie = await h.login("ada");
    expect(await (await h.get("/api/requests/mine", cookie)).json()).toEqual({ requests: [] });
    h.seerr.linkAda(20);
    h.seerr.addRequest({
      id: 70,
      status: 1,
      createdAt: "",
      type: "movie",
      media: { tmdbId: 1001, mediaType: "movie", status: 2 },
      seasons: [],
      requestedBy: { id: 20 },
    });
    h.advance(16_000);
    const { requests } = MyRequestsSchema.parse(await (await h.get("/api/requests/mine", cookie)).json());
    expect(requests.map((r) => r.id)).toEqual([70]);
  });

  it("looks up at most 5 titles at a time for the list", async () => {
    const h = harness();
    h.seerr.linkAda(20);
    for (let i = 0; i < 12; i++) {
      h.seerr.addRequest({
        id: 200 + i,
        status: 1,
        createdAt: "",
        type: "movie",
        media: { tmdbId: 5000 + i, mediaType: "movie", status: 2 },
        seasons: [],
        requestedBy: { id: 20 },
      });
    }
    const cookie = await h.login("ada");
    const { requests } = MyRequestsSchema.parse(await (await h.get("/api/requests/mine", cookie)).json());
    expect(requests).toHaveLength(12);
    expect(requests.map((r) => r.id)).toEqual(Array.from({ length: 12 }, (_, i) => 200 + i));
    expect(h.seerr.titleCalls.max).toBeGreaterThan(1);
    expect(h.seerr.titleCalls.max).toBeLessThanOrEqual(5);
  });

  it("lists only one's own requests, with titles", async () => {
    const h = harness();
    h.seerr.linkAda(20);
    h.seerr.addRequest({
      id: 60,
      status: 2,
      createdAt: "2026-12-02T10:00:00.000Z",
      type: "tv",
      media: { tmdbId: 2001, mediaType: "tv", status: 3 },
      seasons: [{ seasonNumber: 1 }],
      requestedBy: { id: 20 },
    });
    const cookie = await h.login("ada");
    const res = await h.get("/api/requests/mine", cookie);
    const { requests } = MyRequestsSchema.parse(await res.json());
    expect(requests.map((r) => [r.id, r.state, r.title.title, r.seasons, r.canCancel])).toEqual([
      [60, "processing", "Invented Show", [1], false],
    ]);
    const list = h.seerr.calls.find((c) => c.path === "/api/v1/request");
    expect(list?.query.get("requestedBy")).toBe("20");
    expect(list?.apiUser).toBe("20");
    // Listing creates no Seerr user.
    const fresh = harness();
    const c2 = await fresh.login("ada");
    expect(await (await fresh.get("/api/requests/mine", c2)).json()).toEqual({ requests: [] });
    expect(fresh.seerr.calls.some((c) => c.path.includes("import"))).toBe(false);
  });

  it("withdraws only one's own pending requests", async () => {
    const h = harness();
    h.seerr.linkAda(20);
    h.seerr.addRequest({
      id: 61,
      status: 1,
      createdAt: "",
      type: "movie",
      media: { tmdbId: 1004, mediaType: "movie", status: 2 },
      seasons: [],
      requestedBy: { id: 20 },
    });
    h.seerr.addRequest({
      id: 62,
      status: 2,
      createdAt: "",
      type: "movie",
      media: { tmdbId: 1005, mediaType: "movie", status: 3 },
      seasons: [],
      requestedBy: { id: 20 },
    });
    const cookie = await h.login("ada");
    const del = (id: number) =>
      h.request(`/api/requests/${id}`, {
        method: "DELETE",
        headers: { Cookie: cookie, Origin: "http://player.test", "Content-Type": "application/json" },
      });
    // Ben's request (id 50): refused, and Seerr is never asked to delete it.
    const other = await del(50);
    expect(other.status).toBe(403);
    expect(h.seerr.requests.some((r) => r.id === 50)).toBe(true);
    const approved = await del(62);
    expect(approved.status).toBe(422);
    expect(h.seerr.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    expect((await del(61)).status).toBe(200);
    expect(h.seerr.requests.some((r) => r.id === 61)).toBe(false);
    expect((await del(9999)).status).toBe(404);
  });

  it("seasons for the picker skip the specials", async () => {
    const h = harness();
    const cookie = await h.login("ben");
    const body = TvSeasonsSchema.parse(await (await h.get("/api/requests/tv/2001", cookie)).json());
    expect(body.seasons).toEqual([
      { number: 1, episodes: 8, availability: "available" },
      { number: 2, episodes: 8, availability: "unknown" },
    ]);
    expect((await h.get("/api/requests/tv/abc", cookie)).status).toBe(404);
  });

  it("Seerr refusing a duplicate is request-refused", async () => {
    const h = harness();
    const cookie = await h.login("ben");
    const res = await h.post("/api/requests", { mediaType: "movie", tmdbId: 1001 }, cookie);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "request-refused", upstream: "seerr" });
  });

  it("images: only TMDB sizes and file names, through Seerr's proxy, else from TMDB", async () => {
    const h = harness();
    const cookie = await h.login("ben");
    const ok = await h.get("/api/requests/image/w342/abcdefghij1.jpg", cookie);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/jpeg");
    expect(ok.headers.get("cache-control")).toBe("private, max-age=604800");
    expect(h.seerr.calls.at(-1)?.path).toBe("/imageproxy/tmdb/t/p/w342/abcdefghij1.jpg");
    h.seerr.setProxy(false);
    const direct = await h.get("/api/requests/image/w500/abcdefghij2.png", cookie);
    expect(direct.status).toBe(200);
    expect(h.tmdbCalls).toEqual(["https://image.tmdb.org/t/p/w500/abcdefghij2.png"]);
    const before = h.seerr.calls.length;
    for (const path of [
      "/api/requests/image/w9999/abcdefghij1.jpg",
      "/api/requests/image/w342/short.jpg",
      "/api/requests/image/w342/abcdefghij1.svg",
      "/api/requests/image/w342/..%2F..%2Fapi%2Fv1%2Fsettings",
      "/api/requests/image/w342/abcdefghij1.jpg%3Fx",
      "/api/requests/image/w342/a/b.jpg",
    ]) {
      expect((await h.get(path, cookie)).status, path).toBe(404);
    }
    expect(h.seerr.calls.length).toBe(before);
    expect(h.tmdbCalls).toHaveLength(1);
    expect((await h.get("/api/requests/image/w342/abcdefghij1.jpg")).status).toBe(401);
  });

  it("feature off: the routes are not there; Seerr not set: 503", async () => {
    const off = harness({ features: ["films", "series"] });
    const c1 = await off.login("ben");
    expect((await off.get("/api/requests/search?q=x", c1)).status).toBe(404);
    expect((await off.post("/api/requests", { mediaType: "movie", tmdbId: 1 }, c1)).status).toBe(404);
    const none = harness({ seerr: null });
    const c2 = await none.login("ben");
    const res = await none.get("/api/requests/search?q=xx", c2);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "unavailable", upstream: "seerr" });
    expect(off.seerr.calls).toHaveLength(0);
  });

  it("needs a session", async () => {
    const h = harness();
    expect((await h.get("/api/requests/mine")).status).toBe(401);
    expect(h.seerr.calls).toHaveLength(0);
  });

  it("finds titles with spaces and signs in them, which Seerr takes percent-encoded only", async () => {
    const h = harness();
    const cookie = await h.login("ben");
    for (const q of ["Invented Request", "What's up, Doc? (1+1)*!"]) {
      const res = await h.get(`/api/requests/search?q=${encodeURIComponent(q)}`, cookie);
      expect(res.status).toBe(200);
      expect(h.seerr.calls.findLast((c) => c.path === "/api/v1/search")?.query.get("query")).toBe(q);
    }
  });

  it("maps Seerr's states", () => {
    expect(requestState(1, 2)).toBe("pending");
    expect(requestState(2, 2)).toBe("approved");
    expect(requestState(2, 3)).toBe("processing");
    // approved, but nothing is downloading: no release found yet, or Seerr has not seen the new file
    expect(requestState(2, 3, [])).toBe("waiting");
    expect(requestState(2, 4, [])).toBe("waiting");
    expect(requestState(2, 3, [{ title: "x" }])).toBe("processing");
    expect(requestState(2, 5, [])).toBe("available");
    expect(requestState(2, 4)).toBe("processing");
    expect(requestState(2, 5)).toBe("available");
    expect(requestState(3, 1)).toBe("declined");
    expect(requestState(4, 2)).toBe("failed");
    expect(requestState(5, 5)).toBe("available");
  });
});
