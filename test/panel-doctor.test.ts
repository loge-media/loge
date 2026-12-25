// The panel's Doctor route: `loge doctor` for the signed-in admin, read-only, one diagnosis at a time.
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Docker } from "../src/docker.ts";
import type { Diagnosis } from "../src/doctor.ts";
import { createApp } from "../src/panel/server.ts";

process.env.NODE_ENV = "production";

/** Requests that have come as far as waiting for a diagnosis (the route awaits it once for each). */
let waiting = 0;
vi.mock("../src/doctor.ts", async (load) => {
  const real = await load<typeof import("../src/doctor.ts")>();
  const counted = <T>(p: Promise<T>): Promise<T> =>
    ({
      // biome-ignore lint/suspicious/noThenProperty: stands in for the promise to see who awaits it
      then: (...a: Parameters<Promise<T>["then"]>) => {
        waiting++;
        return p.then(...a);
      },
      finally: (done: () => void) => counted(p.finally(done)),
    }) as unknown as Promise<T>;
  return { ...real, diagnose: (...a: Parameters<typeof real.diagnose>) => counted(real.diagnose(...a)) };
});

const dir = mkdtempSync(join(tmpdir(), "loge-panel-doctor-"));
const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
let asked = 0;
let slow: Promise<void> | undefined;
let fail = false;
const calls = new Set<string>();
const impl: Record<string, unknown> = {
  apiVersion: async () => {
    asked++;
    await slow;
    if (fail) throw Object.assign(new Error("connect ENOENT /var/run/docker.sock"), { code: "ENOENT" });
    return "1.47";
  },
  info: async () => ({ ServerVersion: "28.3.1" }),
  listContainers: async () => [],
  inspect: async () => undefined,
};
const fakeDocker = new Proxy(impl, {
  get(target, key) {
    calls.add(String(key));
    return target[String(key)];
  },
}) as unknown as Docker;
let app: Awaited<ReturnType<typeof createApp>>["app"];
let me: Record<string, string>;

const cookieOf = (r: Response) =>
  r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
const get = (headers = me) => app.request("/api/doctor", { headers });

function files(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      const s = statSync(p);
      if (s.isDirectory()) walk(p);
      // better-auth's database is the sign-in's, not the diagnosis's
      else if (!f.startsWith("panel.db")) out[p] = `${s.mtimeMs} ${readFileSync(p, "base64")}`;
    }
  };
  walk(dir);
  return out;
}

beforeAll(async () => {
  const made = await createApp(dir, fakeDocker);
  app = made.app;
  const post = (path: string, body: unknown, cookie = "") =>
    app.request(path, { method: "POST", headers: { ...H, Cookie: cookie }, body: JSON.stringify(body) });
  const setup = cookieOf(await post("/api/setup/token", { token: made.auth.token() }));
  const admin = await post("/api/setup/admin", { user: "admin", password: "correct horse" }, setup);
  const { apiToken } = (await admin.json()) as { apiToken: string };
  me = { ...H, Cookie: cookieOf(admin), "X-Loge-Token": apiToken };
  const put = await app.request("/api/config", {
    method: "PUT",
    headers: me,
    body: JSON.stringify({ storage: { media: "/srv/m", downloads: "/srv/m/dl" } }),
  });
  expect(await put.json()).toEqual({ valid: true });
});

describe("panel doctor", () => {
  it("needs a session", async () => {
    expect((await get(H)).status).toBe(401);
  });

  it("answers the checks and the report, uncached, and writes nothing", async () => {
    const before = files();
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const d = (await r.json()) as Diagnosis;
    expect(d.checks.find((c) => c.name === "Docker")).toMatchObject({ ok: true, area: "system" });
    expect(d.checks.find((c) => c.name === "loge.yaml")).toMatchObject({ ok: true });
    expect(d.report).toMatch(/^Loge support report\n/);
    expect(files()).toEqual(before);
    expect([...calls].filter((c) => !["apiVersion", "info", "listContainers", "inspect"].includes(c))).toEqual([]);
  });

  it("shares one diagnosis between requests that come together, and runs a new one afterwards", async () => {
    let release = () => {};
    slow = new Promise((r) => {
      release = r;
    });
    const n = asked;
    waiting = 0;
    const both = Promise.all([get(), get()]);
    // the second is through the sign-in check as well and waits for an answer, whichever diagnosis it comes from
    await vi.waitFor(() => expect(waiting).toBe(2), { timeout: 20_000, interval: 5 });
    release();
    const [a, b] = await both;
    expect(asked - n).toBe(1);
    expect(await a.json()).toEqual(await b.json());
    slow = undefined;
    await get();
    expect(asked - n).toBe(2);
  });

  it("reports a Docker that went away, and recovers on the next check", async () => {
    fail = true;
    const d = (await (await get()).json()) as Diagnosis;
    expect(d.checks.find((c) => c.name === "Docker")).toMatchObject({ ok: false });
    expect(d.checks.find((c) => c.name === "Services")?.detail).toBe("not checked: Docker is not reachable");
    fail = false;
    const again = (await (await get()).json()) as Diagnosis;
    expect(again.checks.find((c) => c.name === "Docker")?.ok).toBe(true);
  });
});
