// #25: the panel's password exists only as a hash; the services have a generated login of their own, and an install from
// 0.2.1 or older (one password for both) moves over on its next Apply.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { type Config, parseConfig } from "../src/config.ts";
import { type Ctx, finishServicePassword, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { createApp } from "../src/panel/server.ts";
import { Store } from "../src/secrets.ts";
import * as abs from "../src/wire/audiobookshelf.ts";
import * as dl from "../src/wire/downloads.ts";
import * as jf from "../src/wire/jellyfin.ts";

process.env.NODE_ENV = "production";

const tmp = () => mkdtempSync(join(tmpdir(), "loge-logins-"));
const base = { version: 1, storage: { media: "/srv/media", downloads: "/srv/media/downloads" } };
/** A data folder as 0.2.1 left it: the panel's password in plain text, named by loge.yaml. */
function old(password = "my loge password") {
  const dir = tmp();
  mkdirSync(join(dir, "secrets"), { mode: 0o700 });
  writeFileSync(join(dir, "secrets", "admin.pass"), `${password}\n`, { mode: 0o600 });
  const raw = { ...base, admin: { user: "admin", passwordFile: join(dir, "secrets", "admin.pass") } };
  writeFileSync(join(dir, "loge.yaml"), JSON.stringify(raw));
  return { dir, store: new Store(dir), config: parseConfig(raw) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the services' own password", () => {
  it("is generated once and is not the panel's", () => {
    const dir = tmp();
    const c = parseConfig({ ...base });
    expect(c.admin).toEqual({ user: "admin" });
    const s = new Secrets(new Store(dir), c);
    const pw = s.servicePassword();
    expect(pw).toMatch(/^[A-Za-z2-9]{20}$/);
    expect(new Secrets(new Store(dir), c).servicePassword()).toBe(pw);
    expect(readFileSync(join(dir, "secrets", "services.pass"), "utf8").trim()).toBe(pw);
    expect(s.legacyPassword()).toBeUndefined();
  });

  it("knows the old shared password of an install from 0.2.1 until the move is finished", () => {
    const o = old();
    const s = new Secrets(o.store, o.config);
    expect(s.legacyPassword()).toBe("my loge password");
    expect(s.servicePassword()).not.toBe("my loge password");
    // a password file of the user's own, outside /data/secrets (a hand-written loge.yaml)
    const own = join(tmp(), "pw");
    writeFileSync(own, "typed by hand\n");
    const c = parseConfig({ ...base, admin: { passwordFile: own } });
    expect(new Secrets(new Store(tmp()), c).legacyPassword()).toBe("typed by hand");
  });

  it("finishes the move: the plain-text copy goes and loge.yaml no longer names it", () => {
    const o = old();
    const did = finishServicePassword(o.dir, o.store);
    expect(did).toContain("deleted the saved copy of the old password");
    expect(existsSync(join(o.dir, "secrets", "admin.pass"))).toBe(false);
    const yaml = parse(readFileSync(join(o.dir, "loge.yaml"), "utf8")) as Config;
    expect(yaml.admin).toEqual({ user: "admin" });
    expect(yaml.storage.media).toBe("/srv/media");
    expect(new Secrets(o.store, parseConfig(yaml)).legacyPassword()).toBeUndefined();
    // nothing left to do: a second run reports no change
    expect(finishServicePassword(o.dir, o.store)).toBeUndefined();
  });

  it("leaves a password file of the user's own where it is, and says it is no longer used", () => {
    const dir = tmp();
    const own = join(tmp(), "pw");
    writeFileSync(own, "typed by hand\n");
    writeFileSync(join(dir, "loge.yaml"), JSON.stringify({ ...base, admin: { passwordFile: own } }));
    expect(finishServicePassword(dir, new Store(dir))).toBe(
      `loge.yaml no longer names ${own}; that file is not used any more and can be deleted`,
    );
    expect(readFileSync(own, "utf8")).toBe("typed by hand\n");
    // no loge.yaml in the data folder (CLI with --config): nothing to do, no error
    const bare = tmp();
    expect(finishServicePassword(bare, new Store(bare))).toBeUndefined();
  });
});

describe("panel", () => {
  const fakeDocker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
  const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
  const cookies = (r: Response) =>
    r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  async function panel(dir: string) {
    const made = await createApp(dir, fakeDocker);
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      made.app.request(path, { method: "POST", headers: { ...H, ...headers }, body: JSON.stringify(body) });
    const setup = cookies(await post("/api/setup/token", { token: made.auth.token() }));
    return { ...made, post, setup };
  }

  it("keeps the admin's password as a hash only, and shows the services' login instead", async () => {
    const dir = tmp();
    const p = await panel(dir);
    const made = await p.post(
      "/api/setup/admin",
      { user: "admin", password: "correct horse battery" },
      { Cookie: p.setup },
    );
    expect(made.status).toBe(200);
    const me = { ...H, Cookie: cookies(made), "X-Loge-Token": ((await made.json()) as { apiToken: string }).apiToken };
    // no file under /data holds the typed password
    expect(readdirSync(join(dir, "secrets")).sort()).toEqual(["panel.secret"]);
    for (const f of ["state.json", "panel.db"])
      expect(readFileSync(join(dir, f)).includes("correct horse battery"), f).toBe(false);
    expect(p.store.get<{ admin: unknown }>("panel.draft")?.admin).toEqual({ user: "admin" });
    // before storage is chosen there is no config, so no login to show yet
    const none = await p.app.request("/api/apps-login", { headers: me });
    expect(await none.json()).toEqual({ user: null, password: null, pending: false });
    const put = await p.app.request("/api/config", {
      method: "PUT",
      headers: me,
      body: JSON.stringify({ storage: { media: "/srv/m", downloads: "/srv/m/dl" } }),
    });
    expect(await put.json()).toEqual({ valid: true });
    expect(readFileSync(join(dir, "loge.yaml"), "utf8")).not.toContain("passwordFile");
    const login = (await (await p.app.request("/api/apps-login", { headers: me })).json()) as { password: string };
    expect(login).toMatchObject({ user: "admin", pending: false });
    expect(login.password).toMatch(/^[A-Za-z2-9]{20}$/);
    expect(login.password).toBe(readFileSync(join(dir, "secrets", "services.pass"), "utf8").trim());
    // Loge Desktop's routes are not there on a server
    for (const path of ["watch", "quit"])
      expect((await p.app.request(`/api/desktop/${path}`, { method: "POST", headers: me })).status, path).toBe(404);
    // the cookie alone does not get it
    expect((await p.app.request("/api/apps-login", { headers: { ...H, Cookie: me.Cookie } })).status).toBe(401);
  });

  it("sets a new password from the command line when the old one is forgotten, and ends every session", async () => {
    const dir = tmp();
    const p = await panel(dir);
    const made = await p.post(
      "/api/setup/admin",
      { user: "admin", password: "correct horse battery" },
      { Cookie: p.setup },
    );
    const me = { ...H, Cookie: cookies(made), "X-Loge-Token": ((await made.json()) as { apiToken: string }).apiToken };
    expect((await p.app.request("/api/config", { headers: me })).status).toBe(200);
    // `loge password` opens the same data folder next to the running panel
    const { createAuth } = await import("../src/panel/auth.ts");
    const fresh = await (await createAuth(dir, new Store(dir))).resetPassword();
    expect(fresh?.user).toBe("admin");
    expect(fresh?.password).toMatch(/^[A-Za-z2-9]{20}$/);
    expect((await p.app.request("/api/config", { headers: me })).status).toBe(401);
    const signIn = (password: string) => p.post("/api/auth/sign-in/username", { username: "admin", password });
    expect((await signIn("correct horse battery")).status).toBe(401);
    expect((await signIn(fresh?.password ?? "")).status).toBe(200);
    // the new password is in no file either
    for (const f of ["state.json", "panel.db"])
      if (existsSync(join(dir, f))) expect(readFileSync(join(dir, f)).includes(fresh?.password ?? "x"), f).toBe(false);
    expect(statSync(join(dir, "panel.db")).mode & 0o777).toBe(0o600);
    // nothing to reset before setup
    const empty = tmp();
    expect(await (await createAuth(empty, new Store(empty))).resetPassword()).toBeUndefined();
  });

  it("does not show a login for apps while an old install still waits for its Apply", async () => {
    const o = old();
    const p = await panel(o.dir);
    // taking over a loge.yaml install: the services' login proves who you are (here still the old shared password)
    expect(
      (await p.post("/api/setup/admin", { user: "admin", password: "another password" }, { Cookie: p.setup })).status,
    ).toBe(403);
    const made = await p.post("/api/setup/admin", { user: "admin", password: "my loge password" }, { Cookie: p.setup });
    expect(made.status).toBe(200);
    const me = { ...H, Cookie: cookies(made), "X-Loge-Token": ((await made.json()) as { apiToken: string }).apiToken };
    const login = await (await p.app.request("/api/apps-login", { headers: me })).json();
    expect(login).toEqual({ user: "admin", password: null, pending: true });
  });

  it("changes the panel's password only with the API token, and hands out the new session's token", async () => {
    const p = await panel(tmp());
    const made = await p.post(
      "/api/setup/admin",
      { user: "admin", password: "correct horse battery" },
      { Cookie: p.setup },
    );
    const cookie = cookies(made);
    const token = ((await made.json()) as { apiToken: string }).apiToken;
    const body = {
      currentPassword: "correct horse battery",
      newPassword: "a better password",
      revokeOtherSessions: true,
    };
    expect((await p.post("/api/auth/change-password", body, { Cookie: cookie })).status).toBe(401);
    const wrong = await p.post(
      "/api/auth/change-password",
      { ...body, currentPassword: "not this one" },
      { Cookie: cookie, "X-Loge-Token": token },
    );
    expect(wrong.status).toBe(400);
    expect(
      (
        await p.post(
          "/api/auth/change-password",
          { ...body, newPassword: "short" },
          { Cookie: cookie, "X-Loge-Token": token },
        )
      ).status,
    ).toBe(400);
    const ok = await p.post("/api/auth/change-password", body, { Cookie: cookie, "X-Loge-Token": token });
    expect(ok.status).toBe(200);
    const next = { ...H, Cookie: cookies(ok), "X-Loge-Token": ok.headers.get("x-loge-token") ?? "" };
    expect(next["X-Loge-Token"]).not.toBe(token);
    expect((await p.app.request("/api/config", { headers: next })).status).toBe(200);
    // the old session is over, and so is the old password
    expect(
      (await p.app.request("/api/config", { headers: { ...H, Cookie: cookie, "X-Loge-Token": token } })).status,
    ).toBe(401);
    expect(
      (await p.post("/api/auth/sign-in/username", { username: "admin", password: "correct horse battery" })).status,
    ).toBe(401);
    expect(
      (await p.post("/api/auth/sign-in/username", { username: "admin", password: "a better password" })).status,
    ).toBe(200);
  });
});

// ------------------------------------------------------------------ the services move over (fakes of their login APIs)

/** A service that knows one user with one password and lets a signed-in client change it. */
async function service(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => {
      body += d;
    });
    req.on("end", () => handler(req, body, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() };
}

function ctxFor(o: ReturnType<typeof old>, url: string): Ctx {
  return {
    config: o.config,
    store: o.store,
    secrets: new Secrets(o.store, o.config),
    url: () => url,
    container: () => "id",
    log: () => {},
  } as unknown as Ctx;
}

describe("an install from 0.2.1 moves its services to the new login", () => {
  it("Jellyfin: the user's password is replaced once with the API key, then left alone", async () => {
    const o = old();
    o.store.setSecret("jellyfin.apikey", "key");
    let password = "my loge password";
    const calls: string[] = [];
    const s = await service((req, body, res) => {
      const path = (req.url ?? "").split("?")[0] ?? "";
      const keyed = String(req.headers.authorization).includes('Token="key"');
      const json = (code: number, v: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(v));
      };
      calls.push(`${req.method} ${req.url}`);
      if (path === "/System/Info") return json(keyed ? 200 : 401, {});
      if (path === "/Users/AuthenticateByName")
        return (JSON.parse(body) as { Pw: string }).Pw === password
          ? json(200, { AccessToken: "t", User: { Id: "u1" } })
          : json(401, {});
      if (path === "/Users" && keyed) return json(200, [{ Id: "u1", Name: "Admin" }]);
      if (path === "/Users/Password" && keyed && req.url?.includes("userId=u1")) {
        // an administrator's key needs no current password
        password = (JSON.parse(body) as { NewPw: string }).NewPw;
        res.writeHead(204);
        return res.end();
      }
      json(404, {});
    });
    try {
      const ctx = ctxFor(o, s.url);
      // before the step ran, Loge still gets in with the old password (the final test's probe, a missing API key)
      expect((await jf.userLogin(ctx))?.User.Id).toBe("u1");
      const first = await jf.appsLogin(ctx);
      expect(first.status).toBe("done");
      expect(first.detail).toMatch(/^Admin has a new password: the login for apps/);
      expect(password).toBe(ctx.secrets.servicePassword());
      calls.length = 0;
      expect((await jf.appsLogin(ctx)).status).toBe("ok");
      expect(calls).toEqual([]);
      // changed in Jellyfin by its owner later: Loge does not put its own back
      password = "the owner's own choice";
      expect((await jf.appsLogin(ctx)).status).toBe("ok");
      expect(password).toBe("the owner's own choice");
    } finally {
      s.close();
    }
  });

  it("an adopted Jellyfin: Loge's own user moves, a user of the same name with another password is never touched", async () => {
    const o = old();
    o.store.setSecret("jellyfin.apikey", "key");
    let password = "my loge password";
    let sets = 0;
    const s = await service((req, body, res) => {
      const path = (req.url ?? "").split("?")[0] ?? "";
      const json = (code: number, v: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(v));
      };
      if (path === "/System/Info") return json(200, {});
      if (path === "/Users/AuthenticateByName")
        return json((JSON.parse(body) as { Pw: string }).Pw === password ? 200 : 401, {});
      if (path === "/Users") return json(200, [{ Id: "u9", Name: "admin", Policy: { IsAdministrator: true } }]);
      if (path === "/Users/Password") {
        sets++;
        password = (JSON.parse(body) as { NewPw: string }).NewPw;
        res.writeHead(204);
        return res.end();
      }
      json(404, {});
    });
    try {
      const ctx = ctxFor(o, s.url);
      expect((await jf.logeUser(ctx)).status).toBe("done");
      expect(password).toBe(ctx.secrets.servicePassword());
      expect((await jf.logeUser(ctx)).status).toBe("ok");
      expect(sets).toBe(1);
      // somebody else's "admin": neither the services' nor the old password fits, and Loge did not make it
      const other = old();
      other.store.setSecret("jellyfin.apikey", "key");
      password = "theirs";
      await expect(jf.logeUser(ctxFor(other, s.url))).rejects.toThrow(/already has a user admin with another password/);
      expect(password).toBe("theirs");
      expect(sets).toBe(1);
    } finally {
      s.close();
    }
  });

  it("rdt-client: in with the old password once, then its login is updated", async () => {
    const o = old();
    let password = "my loge password";
    let n = 0;
    const s = await service((req, body, res) => {
      const b = body ? (JSON.parse(body) as { userName?: string; password?: string }) : {};
      const signedIn = /SID=(\d+)/.test(String(req.headers.cookie));
      if (req.url === "/Api/Authentication/IsLoggedIn") res.writeHead(401);
      else if (req.url === "/Api/Authentication/Login")
        res.writeHead(
          b.password === password ? 200 : 400,
          b.password === password ? { "Set-Cookie": `SID=${++n}; path=/` } : {},
        );
      else if (req.url === "/Api/Authentication/Update" && signedIn) {
        password = b.password ?? "";
        res.writeHead(200);
      } else if (req.url === "/Api/Settings" && signedIn) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(req.method === "GET" ? "[]" : "{}");
      } else res.writeHead(401);
      res.end();
    });
    try {
      const ctx = ctxFor(o, s.url);
      const first = await dl.rdtclient(ctx);
      expect(first).toMatchObject({
        status: "done",
        detail: expect.stringMatching(/^new password \(the login for apps\)/),
      });
      expect(password).toBe(ctx.secrets.servicePassword());
      // the second run changes the settings it wanted (the fake keeps none) but never the password again
      expect((await dl.rdtclient(ctx)).detail).not.toMatch(/new password/);
      // neither password fits (changed in rdt-client itself): a sentence, no lockout loop
      password = "changed there";
      await expect(dl.rdtclient(ctx)).rejects.toThrow(/rdt-client does not accept the login for apps \(admin\)/);
    } finally {
      s.close();
    }
  });

  it("qBittorrent and Audiobookshelf: the same, through their own password calls", async () => {
    const o = old();
    let password = "my loge password";
    const s = await service((req, body, res) => {
      const json = (code: number, v: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(v));
      };
      const form = new URLSearchParams(body);
      if (req.url === "/api/v2/auth/login") {
        const good = form.get("password") === password;
        res.writeHead(good ? 204 : 200, good ? { "Set-Cookie": "SID=1; path=/" } : {});
        return res.end(good ? "" : "Fails.");
      }
      if (req.url === "/api/v2/app/setPreferences" && String(req.headers.cookie).includes("SID=1")) {
        password = (JSON.parse(form.get("json") ?? "{}") as { web_ui_password: string }).web_ui_password;
        res.writeHead(200);
        return res.end();
      }
      if (req.url === "/api/v2/app/preferences" && String(req.headers.cookie).includes("SID=1"))
        return json(200, { save_path: "/media/downloads", temp_path: "/media/downloads/incomplete" });
      // Audiobookshelf
      if (req.url === "/status") return json(200, { isInit: true });
      if (req.url === "/login")
        return (JSON.parse(body) as { password: string }).password === password
          ? json(200, { user: { accessToken: "abs-token" } })
          : json(401, {});
      if (
        req.url === "/api/me/password" &&
        req.method === "PATCH" &&
        req.headers.authorization === "Bearer abs-token"
      ) {
        const b = JSON.parse(body) as { password: string; newPassword: string };
        if (b.password !== password) return json(400, {});
        password = b.newPassword;
        return json(200, {});
      }
      if (req.url === "/api/libraries" && req.method === "GET")
        return json(200, {
          libraries: abs.LIBRARIES.map((l, i) => ({
            id: String(i),
            name: l.name,
            mediaType: l.mediaType,
            folders: [{ fullPath: l.path }],
          })),
        });
      json(404, {});
    });
    try {
      const ctx = ctxFor(o, s.url);
      const pw = ctx.secrets.servicePassword();
      expect(await dl.qbittorrent(ctx)).toEqual({ status: "done", detail: "new password (the login for apps)" });
      expect(password).toBe(pw);
      expect(await dl.qbittorrent(ctx)).toEqual({ status: "ok", detail: "login works" });
      password = "my loge password";
      expect(await abs.setup(ctx)).toEqual({ status: "done", detail: "new password (the login for apps)" });
      expect(password).toBe(pw);
      expect((await abs.setup(ctx)).status).toBe("ok");
      password = "changed there";
      await expect(abs.setup(ctx)).rejects.toThrow(/Audiobookshelf does not accept the login for apps/);
      await expect(dl.qbittorrent(ctx)).rejects.toThrow(/qBittorrent login failed/);
    } finally {
      s.close();
    }
  });
});
