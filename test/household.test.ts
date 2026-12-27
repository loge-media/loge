// The household's profiles: their Jellyfin accounts and Seerr rights, what the panel sets at once, and who may use them
// from where in the player. Invented names only.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportBundle, importBundle } from "../src/backup.ts";
import { type Config, parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import type { PlayerSettings } from "../src/player/contracts.ts";
import { steps } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";
import * as hh from "../src/wire/household.ts";
import { wire } from "../src/wire/index.ts";
import { settingsFor } from "../src/wire/player.ts";
import { harness, USERS } from "./fakes/jellyfin.ts";

interface FakeUser {
  Id: string;
  Name: string;
  password: string;
  Policy: Record<string, unknown>;
  Configuration: Record<string, unknown>;
}

const servers: { close(): void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** Jellyfin's and Seerr's user endpoints as probed on Jellyfin 12.2 and Seerr 3.5. */
async function media() {
  const users: FakeUser[] = [
    { Id: "0".repeat(32), Name: "admin", password: "x", Policy: { IsAdministrator: true }, Configuration: {} },
  ];
  const seerr = [{ id: 1, permissions: 2, jellyfinUserId: "0".repeat(32), jellyfinUsername: "admin" }];
  const writes: string[] = [];
  const fail = new Set<string>();
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => {
      raw += d;
    });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      const body = raw ? JSON.parse(raw) : {};
      const send = (code: number, v?: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(v === undefined ? "" : JSON.stringify(v));
      };
      const path = url.pathname;
      const u = users.find((x) => x.Id === (url.searchParams.get("userId") ?? path.split("/")[2]));
      if (req.method === "POST") {
        writes.push(path);
        if (path === "/Users/AuthenticateByName") writes.pop(); // changes nothing
        for (const f of fail) if (path.includes(f)) return send(500, { message: "no" });
      }
      if (path === "/System/Info") return send(200, {});
      if (path === "/Users" && req.method === "GET") return send(200, users);
      if (path === "/Users/AuthenticateByName") {
        const who = users.find((x) => x.Name === body.Username);
        if (!who || who.Policy.IsDisabled) return send(401);
        if (who.password === body.Pw) return send(200, { User: who });
        const tries = Number(who.Policy.InvalidLoginAttemptCount ?? 0) + 1;
        who.Policy = {
          ...who.Policy,
          InvalidLoginAttemptCount: tries,
          IsDisabled: tries === who.Policy.LoginAttemptsBeforeLockout,
        };
        return send(401);
      }
      if (path === "/Users/New") {
        const n = {
          Id: String(users.length).padStart(32, "a"),
          Name: body.Name,
          password: body.Password ?? "",
          Policy: { IsAdministrator: false, IsDisabled: false, EnableRemoteAccess: true, MaxParentalRating: null },
          Configuration: { SubtitleMode: "Default", PlayDefaultAudioTrack: true },
        };
        if (users.some((x) => x.Name.toLowerCase() === n.Name.toLowerCase())) return send(400, "name taken");
        if (fail.has("password in /Users/New")) n.password = ""; // Jellyfin saves the account first, then its password
        users.push(n);
        if (fail.has("password in /Users/New")) return res.destroy();
        if (fail.has("answer to /Users/New")) return res.destroy();
        return send(200, n);
      }
      if (path === "/Users/Password" && u) {
        u.password = body.ResetPassword ? "" : body.NewPw;
        return send(204);
      }
      if (path === "/Users/Configuration" && u) {
        u.Configuration = body;
        return send(204);
      }
      if (path === "/Users" && u) {
        u.Name = body.Name;
        return send(204);
      }
      if (path.endsWith("/Policy") && u) {
        u.Policy = body;
        return send(204);
      }
      if (path === "/QuickConnect/Authorize")
        return url.searchParams.get("code") === "123456" ? send(200, true) : send(404, "Unknown code");
      if (path === "/api/v1/user") return send(200, { results: seerr });
      if (path === "/api/v1/user/import-from-jellyfin") {
        for (const id of body.jellyfinUserIds)
          seerr.push({
            id: seerr.length + 1,
            permissions: 32,
            jellyfinUserId: id,
            jellyfinUsername: users.find((x) => x.Id === id)?.Name ?? "",
          });
        return send(201, []);
      }
      const m = /^\/api\/v1\/user\/(\d+)\/settings\/permissions$/.exec(path);
      const s = seerr.find((x) => x.id === Number(m?.[1]));
      if (s) {
        s.permissions = body.permissions;
        return send(200, body);
      }
      send(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const store = new Store(mkdtempSync(join(tmpdir(), "loge-household-")));
  const ctx = (config: Config): Ctx => {
    const secrets = new Secrets(store, config);
    for (const k of ["jellyfin", "seerr"]) secrets.set(`${k}.apikey`, `${k}key`);
    return { config, store, secrets, docker: {} as Docker, url: () => url, container: () => undefined, log: () => {} };
  };
  const named = (n: string) => users.find((x) => x.Name === n) as FakeUser;
  return { users, seerr, writes, fail, store, ctx, named };
}

const conf = (profiles: unknown, more: Record<string, unknown> = {}) =>
  parseConfig({ version: 1, storage: { media: "/srv/media", downloads: "/srv/media/dl" }, profiles, ...more });
const mia = { id: "miamiamia", name: "Mia" };
const tom = { id: "tomtomtom", name: "Tom", newTitles: "auto" };

describe("the config", () => {
  it("wants a name of its own for everyone", () => {
    expect(conf([mia]).profiles).toEqual([{ ...mia, newTitles: "ask" }]);
    expect(() => conf([mia, { id: "miamiami2", name: "mia" }])).toThrow(/there twice/);
    // what Jellyfin takes for a user name, no more and no less (tried on 12.2)
    expect(conf([{ id: "nameokaay", name: "ไทยที่ Zoë" }]).profiles).toHaveLength(1);
    expect(() => conf([{ id: "nameokaay", name: "Mia²" }])).toThrow(/letters/);
    expect(() => conf([{ id: "adminadmin", name: "Admin" }])).toThrow(/admin's name/);
    expect(() => conf([mia, { ...tom, id: mia.id }])).toThrow(/two profiles/);
    expect(() => conf([{ id: "miamiamia", name: "Mia<b>" }])).toThrow(/letters/);
  });

  it("has the steps only once there are profiles", () => {
    const ids = (c: Config) => steps(c).map((s) => s.id);
    expect(ids(conf(undefined))).not.toContain("householdProfiles");
    expect(ids(conf([]))).toContain("householdProfiles"); // the last one was removed: its account goes off
    expect(ids(conf([mia], { plugins: ["core", "downloads", "requests"], mode: "download" }))).toContain(
      "householdRequests",
    );
    const requests = { plugins: ["core", "downloads", "requests"], mode: "download" };
    expect(ids(conf(undefined, requests))).not.toContain("householdRequests");
    expect(ids(conf([], requests))).toContain("householdRequests"); // the last one was removed: its rights go
    const adopted = { ...requests, adopt: { jellyfin: { container: "jf" }, seerr: { container: "requests" } } };
    expect(ids(conf([], adopted))).not.toContain("householdRequests");
  });
});

describe("Jellyfin accounts", () => {
  it("are made once, open at home only, and a second Apply changes nothing", async () => {
    const m = await media();
    const ctx = m.ctx(conf([mia, tom]));
    expect(await hh.profiles(ctx)).toMatchObject({ status: "done", detail: "Mia added, Tom added" });
    expect(m.named("Mia")).toMatchObject({
      password: "",
      Policy: { IsAdministrator: false, EnableRemoteAccess: false, LoginAttemptsBeforeLockout: 10 },
      // the rest of the settings went back as they were
      Configuration: { SubtitleMode: "OnlyForced", PlayDefaultAudioTrack: true },
    });
    m.writes.length = 0;
    expect(await hh.profiles(ctx)).toMatchObject({ status: "ok", detail: "Mia, Tom" });
    expect(m.writes).toEqual([]);
  });

  it("a failure halfway never leaves an account without a password open, and the next Apply goes on with it", async () => {
    const m = await media();
    const ctx = m.ctx(conf([mia]));
    m.fail.add("/Policy");
    await expect(hh.profiles(ctx)).rejects.toThrow();
    expect(m.named("Mia").password.length).toBeGreaterThan(20);
    m.fail.clear();
    await hh.profiles(ctx);
    expect(m.users).toHaveLength(2);
    expect(m.named("Mia")).toMatchObject({ password: "", Policy: { EnableRemoteAccess: false } });
  });

  it("never touch a user Loge did not make", async () => {
    const m = await media();
    m.users.push({ Id: "f".repeat(32), Name: "mia", password: "own", Policy: {}, Configuration: {} });
    await expect(hh.profiles(m.ctx(conf([mia])))).rejects.toThrow(/already has a user mia/);
    expect(m.writes).toEqual([]);
  });

  it("follow a new name; a removed profile is switched off and comes back with its account", async () => {
    const m = await media();
    await hh.profiles(m.ctx(conf([mia, tom])));
    const id = m.named("Mia").Id;
    expect(await hh.profiles(m.ctx(conf([{ ...mia, name: "Mia R." }, tom])))).toMatchObject({ status: "done" });
    expect(m.named("Mia R.").Id).toBe(id);
    expect(await hh.profiles(m.ctx(conf([tom])))).toMatchObject({ detail: "Mia R. switched off" });
    expect(m.named("Mia R.").Policy.IsDisabled).toBe(true);
    expect(await hh.profiles(m.ctx(conf([tom])))).toMatchObject({ status: "ok" });
    // added again in the panel: a new profile id, the same name
    expect(await hh.profiles(m.ctx(conf([tom, { id: "newnewnew", name: "Mia R." }])))).toMatchObject({
      detail: "Mia R. is back",
    });
    expect(m.named("Mia R.")).toMatchObject({ Id: id, Policy: { IsDisabled: false } });
    expect(await hh.profiles(m.ctx(conf([tom, { id: "newnewnew", name: "Mia R." }])))).toMatchObject({ status: "ok" });
    // and with the old id, by hand in loge.yaml
    await hh.profiles(m.ctx(conf([{ id: "newnewnew", name: "Mia R." }])));
    await hh.profiles(m.ctx(conf([tom])));
    expect(m.named("Tom").Policy.IsDisabled).toBe(false);
  });

  it("is found again when Jellyfin made it and the answer got lost", async () => {
    const m = await media();
    const ctx = m.ctx(conf([mia]));
    m.fail.add("answer to /Users/New");
    await expect(hh.profiles(ctx)).rejects.toThrow();
    expect(await hh.status(ctx)).toEqual([{ id: mia.id, state: "new", lock: null }]);
    m.fail.clear();
    expect(await hh.profiles(ctx)).toMatchObject({ status: "done", detail: "Mia added" });
    expect(m.users).toHaveLength(2);
    expect(m.named("Mia").Policy).toMatchObject({ EnableRemoteAccess: false });
    expect(await hh.profiles(ctx)).toMatchObject({ status: "ok" });
  });

  it("is never somebody else's of that name, also not when an Apply broke off while it was made", async () => {
    for (const lost of ["answer to /Users/New", "/Users/New"]) {
      const m = await media();
      const ctx = m.ctx(conf([mia]));
      m.fail.add(lost);
      await expect(hh.profiles(ctx)).rejects.toThrow();
      m.fail.clear();
      // before the next Apply somebody makes a user of that name in Jellyfin
      const theirs = {
        Id: "f".repeat(32),
        Name: "Mia",
        password: "their own",
        Policy: { IsAdministrator: false, IsDisabled: false, EnableRemoteAccess: true },
        Configuration: { SubtitleMode: "Always" },
      };
      m.users.push(structuredClone(theirs));
      for (let i = 0; i < 2; i++)
        await expect(hh.profiles(ctx)).rejects.toThrow("Jellyfin already has a user Mia that Loge did not make");
      expect(m.users.find((u) => u.Id === theirs.Id)).toEqual(theirs);
      expect((await hh.status(ctx))[0]?.state).toBe("new");
      // with another name Loge goes on with the account it had made
      await hh.profiles(m.ctx(conf([{ ...mia, name: "Mia B" }])));
      expect(m.users.map((u) => u.Name).sort()).toEqual(["Mia", "Mia B", "admin"]);
      expect(m.users.find((u) => u.Id === theirs.Id)).toEqual(theirs);
    }
  });

  it("never stays without a password when Jellyfin stopped halfway through making it", async () => {
    // behind the user's own proxy nobody is "at home": the account must not open without asking
    const away = { access: { mode: "proxy", domain: "example.org" } };
    for (const removed of [false, true]) {
      const m = await media();
      const ctx = m.ctx(conf([mia], away));
      m.fail.add("password in /Users/New");
      await expect(hh.profiles(ctx)).rejects.toThrow();
      m.fail.clear();
      expect(m.users[1]?.password).toBe("");
      if (removed) await hh.profiles(m.ctx(conf([], away)));
      await hh.profiles(ctx);
      expect(m.users).toHaveLength(2);
      expect(m.named("Mia").password.length).toBeGreaterThan(20);
      expect((await hh.status(ctx))[0]).toMatchObject({ lock: "unset" });
    }
  });

  it("is made only once when Jellyfin answers late, and an administrator is never taken for it", async () => {
    const m = await media();
    const ctx = m.ctx(conf([mia]));
    m.fail.add("/Users/New");
    await expect(hh.profiles(ctx)).rejects.toThrow();
    const as = hh.accountsOf(m.store)[mia.id]?.as;
    expect(as).toMatch(/^Mia [0-9a-f]{12}$/);
    await expect(hh.profiles(ctx)).rejects.toThrow();
    expect(hh.accountsOf(m.store)[mia.id]?.as).toBe(as);
    m.fail.clear();
    const boss = { Id: "e".repeat(32), Name: as ?? "", password: "x", Policy: { IsAdministrator: true } };
    m.users.push({ ...structuredClone(boss), Configuration: {} });
    await hh.profiles(ctx);
    expect(m.users.find((u) => u.Id === boss.Id)).toMatchObject(boss);
    expect(m.named("Mia").Id).not.toBe(boss.Id);
  });

  it("comes to Seerr only under its real name", async () => {
    const m = await media();
    const ctx = m.ctx(conf([mia]));
    m.fail.add("answer to /Users/New");
    await expect(hh.profiles(ctx)).rejects.toThrow();
    m.fail.clear();
    m.users.push({ Id: "f".repeat(32), Name: "Mia", password: "own", Policy: {}, Configuration: {} });
    await expect(hh.profiles(ctx)).rejects.toThrow(/did not make/);
    expect(await hh.requesters(ctx)).toMatchObject({ status: "ok", detail: "none" });
    expect(m.seerr).toHaveLength(1);
    const other = m.ctx(conf([{ ...mia, name: "Mia B" }]));
    await hh.profiles(other);
    await hh.requesters(other);
    expect(m.seerr.map((x) => x.jellyfinUsername)).toEqual(["admin", "Mia B"]);
  });

  it("is switched off when the profile goes before its account was finished", async () => {
    const m = await media();
    m.fail.add("answer to /Users/New");
    await expect(hh.profiles(m.ctx(conf([mia])))).rejects.toThrow();
    m.fail.clear();
    await hh.profiles(m.ctx(conf([])));
    expect(m.users[1]?.Policy.IsDisabled).toBe(true);
    await hh.profiles(m.ctx(conf([mia])));
    expect(m.users.map((u) => u.Name)).toEqual(["admin", "Mia"]);
    expect(m.named("Mia").Policy.IsDisabled).toBe(false);
  });

  it("let two people swap names, and one take the name of someone who left", async () => {
    const m = await media();
    await hh.profiles(m.ctx(conf([mia, tom])));
    const [a, b] = [m.named("Mia").Id, m.named("Tom").Id];
    const swapped = m.ctx(
      conf([
        { ...mia, name: "Tom" },
        { ...tom, name: "Mia" },
      ]),
    );
    await hh.profiles(swapped);
    expect([m.named("Tom").Id, m.named("Mia").Id]).toEqual([a, b]);
    expect(await hh.profiles(swapped)).toMatchObject({ status: "ok" });
    // the first (called Tom now) leaves, the second takes the name
    await hh.profiles(m.ctx(conf([{ ...tom, name: "Tom" }])));
    expect(m.named("Tom")).toMatchObject({ Id: b, Policy: { IsDisabled: false } });
    expect(m.users.find((u) => u.Id === a)?.Policy.IsDisabled).toBe(true);
  });

  it("comes back even when the first try to switch it on fails", async () => {
    const m = await media();
    await hh.profiles(m.ctx(conf([mia])));
    await hh.profiles(m.ctx(conf([])));
    const again = m.ctx(conf([{ id: "newnewnew", name: "Mia" }]));
    m.fail.add("/Policy");
    await expect(hh.profiles(again)).rejects.toThrow();
    expect(await hh.status(again)).toEqual([{ id: "newnewnew", state: "new", lock: null }]);
    m.fail.clear();
    expect(await hh.profiles(again)).toMatchObject({ detail: "Mia is back" });
    expect(m.named("Mia").Policy.IsDisabled).toBe(false);
  });

  it("a lock of Jellyfin's own stays with Apply and goes with a new PIN", async () => {
    const m = await media();
    const ctx = m.ctx(conf([mia]));
    await hh.profiles(ctx);
    m.named("Mia").Policy.IsDisabled = true;
    expect(await hh.profiles(ctx)).toMatchObject({ status: "ok" });
    expect(await hh.status(ctx)).toEqual([{ id: mia.id, state: "locked", lock: "open" }]);
    await hh.setPassword(ctx, mia.id, "4711");
    expect(await hh.status(ctx)).toEqual([{ id: mia.id, state: "ready", lock: "pin" }]);
  });

  it("a PIN is for home, a password also for away, and neither is written down", async () => {
    const m = await media();
    const ctx = m.ctx(conf([mia]));
    await hh.profiles(ctx);
    await expect(hh.setPassword(ctx, mia.id, "123")).rejects.toThrow(/at least 4/);
    await hh.setPassword(ctx, mia.id, "4711");
    expect(m.named("Mia")).toMatchObject({ password: "4711", Policy: { EnableRemoteAccess: false } });
    await hh.setPassword(ctx, mia.id, "long enough");
    // no lockout there: anyone outside who knows the name could use it to lock Mia out
    expect(m.named("Mia")).toMatchObject({
      password: "long enough",
      Policy: { EnableRemoteAccess: true, LoginAttemptsBeforeLockout: -1, InvalidLoginAttemptCount: 0 },
    });
    // back to none: first the way in from outside goes, so a failure in between is no open account
    m.fail.add("/Users/Password");
    await expect(hh.setPassword(ctx, mia.id, "")).rejects.toThrow();
    expect(m.named("Mia")).toMatchObject({ password: "long enough", Policy: { EnableRemoteAccess: false } });
    m.fail.clear();
    await hh.setPassword(ctx, mia.id, "");
    expect(m.named("Mia").password).toBe("");
    expect(JSON.stringify(m.store.get(hh.ACCOUNTS_KEY))).not.toContain("long enough");
  });

  it("where nobody can tell who is at home, everyone needs a password", async () => {
    const m = await media();
    const lan = m.ctx(conf([mia]));
    await hh.profiles(lan);
    const proxy = m.ctx(conf([mia, tom], { access: { mode: "proxy" } }));
    const r = await hh.profiles(proxy);
    expect(r).toMatchObject({ status: "done", detail: expect.stringMatching(/Mia needs a password now, Tom added/) });
    expect(m.named("Mia").password.length).toBeGreaterThan(20);
    expect(m.named("Tom").password.length).toBeGreaterThan(20);
    await expect(hh.setPassword(proxy, mia.id, "4711")).rejects.toThrow(/at least 8/);
    await expect(hh.setPassword(proxy, mia.id, "")).rejects.toThrow(/at least 8/);
    expect(settingsFor(proxy).profiles).toEqual([]);
    await hh.setPassword(proxy, mia.id, "long enough");
    expect(settingsFor(proxy).profiles.map((p) => p.lock)).toEqual(["password"]);
    expect(await hh.profiles(proxy)).toMatchObject({ status: "ok", detail: expect.stringContaining("Tom") });
    // saved back to home and not applied yet: the old proxy still stands there, so no PIN and no tiles for home
    const back = m.ctx(conf([mia, tom]));
    await expect(hh.setPassword(back, mia.id, "4711")).rejects.toThrow(/at least 8/);
    expect(settingsFor(back).awayAddresses).toEqual(["0.0.0.0/0"]);
    await hh.profiles(back);
    await hh.setPassword(back, mia.id, "4711");
    expect(settingsFor(back).awayAddresses).toEqual([]);
  });

  it("films to take along get 20 GB unless loge.yaml says something else", async () => {
    const m = await media();
    const room = (player?: object) => settingsFor(m.ctx(conf([mia], player ? { player } : {}))).downloads.maxBytes;
    expect(room()).toBe(20_000_000_000);
    expect(room({ downloadsGb: 50 })).toBe(50_000_000_000);
    expect(room({ downloadsGb: 0 })).toBe(0);
  });

  it("sign a TV in by its code", async () => {
    const m = await media();
    const ctx = m.ctx(conf([mia]));
    await expect(hh.connectTv(ctx, mia.id, "123456")).rejects.toThrow(/Apply first/);
    await hh.profiles(ctx);
    await hh.connectTv(ctx, mia.id, "123456");
    await expect(hh.connectTv(ctx, mia.id, "999999")).rejects.toThrow(/does not know this code/);
  });
});

describe("settings restored from a backup", () => {
  /** Mia with a PIN and Tom without, as an install leaves them, and a backup of it. */
  async function saved() {
    const m = await media();
    const ctx = m.ctx(conf([mia, tom]));
    await hh.profiles(ctx);
    await hh.setPassword(ctx, mia.id, "4711");
    writeFileSync(join(m.store.dataDir, "loge.yaml"), "version: 1\n");
    const { path } = exportBundle(m.store.dataDir, mkdtempSync(join(tmpdir(), "loge-household-out-")));
    // one more and Jellyfin locks Mia out
    m.named("Mia").Policy.InvalidLoginAttemptCount = 9;
    m.writes.length = 0;
    /** `lost`: the data folder is gone, too, only the backup is left */
    const restore = (to = m, lost = false) => {
      if (lost)
        for (const f of ["loge.yaml", "state.json", "secrets"]) rmSync(join(to.store.dataDir, f), { recursive: true });
      importBundle(to.store.dataDir, path, { force: true });
    };
    return { m, ctx, restore };
  }

  for (const lost of [false, true])
    it(`on the same server the profiles keep their accounts${lost ? ", also when the data folder was lost" : ""}`, async () => {
      const { m, ctx, restore } = await saved();
      const before = structuredClone(m.users);
      restore(m, lost);
      // nobody is let in by what a backup says; first Loge looks
      expect(settingsFor(ctx).profiles).toEqual([]);
      expect((await hh.status(ctx)).map((s) => s.state)).toEqual(["restored", "restored"]);
      await expect(hh.setPassword(ctx, mia.id, "")).rejects.toThrow(/Apply first/);
      expect(await hh.profiles(ctx)).toEqual({ status: "ok", detail: "Mia, Tom" });
      expect(m.users).toEqual(before);
      expect(m.writes).toEqual([`/Users/${m.named("Mia").Id}/Policy`]); // the count of wrong tries
      expect(await hh.profiles(ctx)).toMatchObject({ status: "ok" });
      expect(m.writes).toHaveLength(1);
      expect((await hh.status(ctx)).map((s) => s.lock)).toEqual(["pin", "open"]);
      expect(settingsFor(ctx).profiles.map((p) => p.lock)).toEqual(["pin", "open"]);
      await hh.setPassword(ctx, mia.id, "0815");
      expect(m.named("Mia").password).toBe("0815");
    });

  it("on a new server with an empty Jellyfin they get new accounts, and who had a PIN needs a new one", async () => {
    const { restore } = await saved();
    const fresh = await media();
    restore(fresh);
    const ctx = fresh.ctx(conf([mia, tom]));
    expect(await hh.profiles(ctx)).toMatchObject({
      status: "done",
      detail: expect.stringMatching(/^Mia added again, without the PIN .*, Tom added; .*Mia: set a password/),
    });
    expect(fresh.users.map((u) => u.Name)).toEqual(["admin", "Mia", "Tom"]);
    expect(fresh.named("Mia").password.length).toBeGreaterThan(20);
    expect(fresh.named("Tom").password).toBe("");
    expect(settingsFor(ctx).profiles.map((p) => p.name)).toEqual(["Tom"]);
    await hh.setPassword(ctx, mia.id, "4711");
    expect(await hh.profiles(ctx)).toEqual({ status: "ok", detail: "Mia, Tom" });
  });

  it("the PIN is still asked for when making the new account breaks off", async () => {
    const { restore } = await saved();
    const fresh = await media();
    restore(fresh);
    const ctx = fresh.ctx(conf([mia]));
    for (const f of ["/Users/New", "answer to /Users/New", "/Policy"]) {
      fresh.fail.clear();
      fresh.fail.add(f);
      await expect(hh.profiles(ctx), f).rejects.toThrow();
    }
    fresh.fail.clear();
    await hh.profiles(ctx);
    expect(fresh.users).toHaveLength(2);
    expect(fresh.named("Mia").password.length).toBeGreaterThan(20);
    expect((await hh.status(ctx))[0]).toMatchObject({ lock: "unset" });
  });

  it("somebody else's user of the same name on the new server is left alone", async () => {
    const { restore } = await saved();
    const fresh = await media();
    fresh.users.push({ Id: "f".repeat(32), Name: "Mia", password: "own", Policy: {}, Configuration: {} });
    const before = structuredClone(fresh.users);
    restore(fresh);
    await expect(hh.profiles(fresh.ctx(conf([mia])))).rejects.toThrow(/already has a user Mia that Loge did not make/);
    expect(fresh.users).toEqual(before);
    expect(fresh.writes).toEqual([]);
  });

  it("an account that was only asked for is not taken over by its name", async () => {
    const m = await media();
    const ctx = m.ctx(conf([mia]));
    m.fail.add("/Users/New");
    await expect(hh.profiles(ctx)).rejects.toThrow();
    m.fail.clear();
    writeFileSync(join(m.store.dataDir, "loge.yaml"), "version: 1\n");
    const { path } = exportBundle(m.store.dataDir);
    m.users.push({ Id: "f".repeat(32), Name: "Mia", password: "own", Policy: {}, Configuration: {} });
    importBundle(m.store.dataDir, path, { force: true });
    await expect(hh.profiles(ctx)).rejects.toThrow(/did not make/);
    expect(m.named("Mia").password).toBe("own");
  });

  it("an account Jellyfin made and Loge never heard of is found again after a restore", async () => {
    const m = await media();
    const ctx = m.ctx(conf([mia]));
    m.fail.add("answer to /Users/New");
    await expect(hh.profiles(ctx)).rejects.toThrow();
    m.fail.clear();
    writeFileSync(join(m.store.dataDir, "loge.yaml"), "version: 1\n");
    const { path } = exportBundle(m.store.dataDir);
    importBundle(m.store.dataDir, path, { force: true });
    await hh.profiles(ctx);
    expect(m.users.map((u) => u.Name)).toEqual(["admin", "Mia"]);
  });

  for (const lost of [false, true])
    it(`how a profile opens is what Jellyfin says now, not the backup${lost ? " (data folder lost)" : ""}`, async () => {
      const { m, ctx, restore } = await saved();
      await hh.setPassword(ctx, mia.id, "long enough");
      await hh.setPassword(ctx, tom.id, "1234");
      restore(m, lost);
      await hh.profiles(ctx);
      expect((await hh.status(ctx)).map((s) => s.lock)).toEqual(["password", "pin"]);
      expect([m.named("Mia").password, m.named("Tom").password]).toEqual(["long enough", "1234"]);
      // and the other way round
      await hh.setPassword(ctx, mia.id, "");
      restore(m, lost);
      await hh.profiles(ctx);
      expect((await hh.status(ctx)).map((s) => s.lock)).toEqual(["open", "pin"]);
    });

  it("someone who joined after the backup is switched off, and back with the account when added again", async () => {
    const { m, ctx, restore } = await saved();
    const eva = { id: "evaevaeva", name: "Eva" };
    await hh.profiles(m.ctx(conf([mia, tom, eva])));
    const id = m.named("Eva").Id;
    restore();
    expect(await hh.profiles(ctx)).toMatchObject({ detail: "Eva switched off" });
    expect(await hh.profiles(m.ctx(conf([mia, tom, { ...eva, id: "newnewnew" }])))).toMatchObject({
      detail: "Eva is back",
    });
    expect(m.named("Eva")).toMatchObject({ Id: id, Policy: { IsDisabled: false } });
    expect((await hh.status(m.ctx(conf([{ ...eva, id: "newnewnew" }]))))[0]).toMatchObject({ lock: "open" });
  });

  it("someone taken out and added again since the backup keeps the account, now under the id of the backup", async () => {
    const { m, ctx, restore } = await saved();
    const id = m.named("Mia").Id;
    await hh.profiles(m.ctx(conf([tom])));
    await hh.profiles(m.ctx(conf([tom, { id: "newnewnew", name: "Mia" }])));
    restore();
    expect(await hh.profiles(ctx)).toEqual({ status: "ok", detail: "Mia, Tom" });
    expect(m.named("Mia")).toMatchObject({ Id: id, password: "4711", Policy: { IsDisabled: false } });
    expect(Object.keys(hh.accountsOf(m.store)).sort()).toEqual([mia.id, tom.id]);
  });

  it("a backup from before there were profiles switches off all that were added since", async () => {
    const m = await media();
    writeFileSync(join(m.store.dataDir, "loge.yaml"), "version: 1\n");
    const { path } = exportBundle(m.store.dataDir);
    await hh.profiles(m.ctx(conf([mia])));
    importBundle(m.store.dataDir, path, { force: true });
    const all = new Set(["jellyfin", "caddy"]);
    const step = async () =>
      (await wire(m.ctx(conf(undefined)), all, all)).find((r) => r.step === "household profiles");
    expect(await step()).toMatchObject({ status: "done", detail: "Mia switched off" });
    expect(m.named("Mia").Policy.IsDisabled).toBe(true);
    expect(await step()).toMatchObject({ status: "ok", detail: "none" });
  });

  it("no administrator is switched off, whatever the file says", async () => {
    const m = await media();
    m.store.set(
      hh.ACCOUNTS_KEY,
      hh.restoredAccounts({ gonegone: { userId: "0".repeat(32), lock: "open" } }, undefined),
    );
    expect(await hh.profiles(m.ctx(conf([])))).toMatchObject({ status: "ok" });
    expect(m.writes).toEqual([]);
    expect(hh.accountsOf(m.store)).toEqual({});
  });

  it("someone who left after the backup is back with the account", async () => {
    const { m, ctx, restore } = await saved();
    const id = m.named("Mia").Id;
    await hh.profiles(m.ctx(conf([tom])));
    restore();
    expect(await hh.profiles(ctx)).toMatchObject({ detail: "Mia is back" });
    expect(m.named("Mia")).toMatchObject({ Id: id, password: "4711", Policy: { IsDisabled: false } });
    expect((await hh.status(ctx))[0]).toEqual({ id: mia.id, state: "ready", lock: "pin" });
  });

  it("while Jellyfin does not answer the question the profile stays shut, and the next Apply asks again", async () => {
    const { m, ctx, restore } = await saved();
    restore();
    m.fail.add("AuthenticateByName");
    await expect(hh.profiles(ctx)).rejects.toThrow(/whether Mia has a PIN/);
    expect(settingsFor(ctx).profiles).toEqual([]);
    m.fail.clear();
    expect(await hh.profiles(ctx)).toMatchObject({ status: "ok" });
  });
});

describe("what a profile may add", () => {
  it("becomes its rights in Seerr; rights an admin gave there stay", async () => {
    const m = await media();
    const three = [mia, tom, { id: "annannann", name: "Ann", newTitles: "none" }];
    const ctx = m.ctx(conf(three));
    await hh.profiles(ctx);
    expect(await hh.requesters(ctx)).toMatchObject({ status: "done" });
    expect(m.seerr.map((s) => s.permissions)).toEqual([2, 32, 160, 0]);
    m.writes.length = 0;
    expect(await hh.requesters(ctx)).toMatchObject({ status: "ok" });
    expect(m.writes).toEqual([]);
    const s = m.seerr[1];
    if (s) s.permissions = 32 | 1024;
    await hh.requesters(m.ctx(conf([{ ...mia, newTitles: "auto" }, tom])));
    expect(m.seerr[1]?.permissions).toBe(160 | 1024);
  });

  it("goes with the profile and comes back with it", async () => {
    const m = await media();
    const auto = { ...mia, newTitles: "auto" };
    const apply = async (profiles: unknown[]) => {
      const ctx = m.ctx(conf(profiles));
      await hh.profiles(ctx);
      return hh.requesters(ctx);
    };
    await apply([auto, tom]);
    const s = m.seerr[1] as (typeof m.seerr)[number];
    s.permissions |= 1024;
    // a failure is made up for by the next Apply
    m.fail.add("/settings/permissions");
    await expect(apply([tom])).rejects.toThrow();
    m.fail.clear();
    expect(await apply([tom])).toMatchObject({ status: "done", detail: "Mia: no requests (left the household)" });
    expect(m.seerr.map((x) => x.permissions)).toEqual([2, 1024, 160]);
    m.writes.length = 0;
    expect(await apply([tom])).toMatchObject({ status: "ok", detail: "Tom" });
    expect(m.writes).toEqual([]);
    // added again in the panel: a new profile id, the same name
    expect(await apply([{ ...auto, id: "newnewnew" }, tom])).toMatchObject({ status: "done" });
    expect(s.permissions).toBe(160 | 1024);
    // the last ones leave
    expect(await apply([])).toMatchObject({ status: "done" });
    expect(m.seerr.map((x) => x.permissions)).toEqual([2, 1024, 0]);
    expect(await apply([])).toMatchObject({ status: "ok", detail: "none" });
  });

  it("goes even when Jellyfin or another person's user makes trouble", async () => {
    const m = await media();
    const before = m.ctx(conf([tom]));
    await hh.profiles(before);
    await hh.requesters(before);
    const after = m.ctx(conf([mia]));
    await hh.profiles(after);
    // as if the step on Jellyfin had not got to Tom
    const accounts = hh.accountsOf(m.store);
    m.store.set(hh.ACCOUNTS_KEY, { ...accounts, [tom.id]: { ...accounts[tom.id], off: undefined } });
    m.fail.add("import-from-jellyfin");
    await expect(hh.requesters(after)).rejects.toThrow();
    expect(m.seerr[1]?.permissions).toBe(0);
  });

  it("needs nothing from Seerr for somebody who never was a user there", async () => {
    const m = await media();
    await hh.profiles(m.ctx(conf([mia])));
    const none = m.ctx(conf([]));
    await hh.profiles(none);
    m.writes.length = 0;
    expect(await hh.requesters(none)).toMatchObject({ status: "ok", detail: "none" });
    expect(m.writes).toEqual([]);
  });

  it("decides whose favourites are downloaded", async () => {
    const m = await media();
    const ctx = m.ctx(conf([mia, tom]));
    await hh.profiles(ctx);
    expect([...hh.notKept(ctx)]).toEqual([m.named("Mia").Id]);
    // one that was removed no longer adds anything either
    expect(hh.notKept(m.ctx(conf([mia]))).has(m.named("Tom").Id)).toBe(true);
  });
});

describe("in the player", () => {
  const profile = (over: Partial<PlayerSettings["profiles"][number]> = {}) => ({
    userId: USERS.ada.id,
    name: "ada",
    lock: "pin" as const,
    requests: true,
    keep: true,
    ...over,
  });
  const HOME = { peer: "192.168.1.20" };
  const tiles = async (h: ReturnType<typeof harness>, headers = {}, o: { peer?: string } = HOME) =>
    ((await (await h.request("/api/profiles", { headers }, o)).json()) as { profiles: unknown[] }).profiles;

  it("shows the tiles at home only", async () => {
    const h = harness({ profiles: [profile()], awayAddresses: ["192.168.1.7"], trustedProxies: ["172.18.0.9"] });
    expect(await tiles(h)).toEqual([{ name: "ada", ask: true }]);
    expect(await tiles(h, {}, { peer: "203.0.113.5" })).toEqual([]);
    expect(await tiles(h, {}, { peer: "100.101.1.1" })).toEqual([]);
    expect(await tiles(h, {}, { peer: "192.168.1.7" })).toEqual([]);
    // through Loge's proxy the visitor's address counts, not the proxy's
    const proxy = { peer: "172.18.0.9" };
    expect(await tiles(h, { "X-Forwarded-For": "192.168.1.20" }, proxy)).toHaveLength(1);
    expect(await tiles(h, { "X-Forwarded-For": "203.0.113.5" }, proxy)).toEqual([]);
    expect(await tiles(h, {}, proxy)).toHaveLength(1);
    // a proxy or tunnel nobody named speaks for someone unknown
    expect(await tiles(h, { "X-Forwarded-For": "192.168.1.20" })).toEqual([]);
    for (const name of ["Cf-Connecting-Ip", "X-Real-Ip", "Forwarded"])
      expect(await tiles(h, { "X-Forwarded-For": "192.168.1.20", [name]: "203.0.113.5" }, proxy), name).toEqual([]);
  });

  it("takes a PIN at home only, and a real password from anywhere", async () => {
    const h = harness({ profiles: [profile()] });
    const body = { username: "Ada", password: USERS.ada.password };
    const away = { peer: "203.0.113.5" };
    expect((await h.post("/api/auth/login", body, "", {}, HOME)).status).toBe(200);
    const calls = h.jf.calls.length;
    const refused = await h.post("/api/auth/login", body, "", {}, away);
    expect(refused.status).toBe(401);
    expect(h.jf.calls).toHaveLength(calls); // Jellyfin was not even asked
    const strong = harness({ profiles: [profile({ lock: "password" })] });
    expect((await strong.post("/api/auth/login", body, "", {}, away)).status).toBe(200);
  });

  it("says what the profile may do, and holds to it", async () => {
    const h = harness({ profiles: [profile({ requests: false, keep: false })] });
    const cookie = await h.login("ada", HOME);
    expect(await (await h.request("/api/auth/me", { headers: { Cookie: cookie } }, HOME)).json()).toMatchObject({
      requests: false,
      keep: false,
      profiles: true,
    });
    const r = await h.post("/api/requests", { mediaType: "movie", tmdbId: 1001 }, cookie, {}, HOME);
    expect(r.status).toBe(422);
    expect(h.seerr.calls).toEqual([]);
    // an account that is no profile keeps everything
    const ben = await h.login("ben", HOME);
    expect(await (await h.request("/api/auth/me", { headers: { Cookie: ben } }, HOME)).json()).toMatchObject({
      requests: true,
      keep: true,
    });
  });
});
