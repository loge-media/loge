// Importing a shared sources preset from a link (#25): redirects, the size limit and what the panel says.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fetchPreset } from "../src/panel/importUrl.ts";
import { createApp } from "../src/panel/server.ts";

const PRESET = "sources:\n  indexers:\n    - name: fixture-indexer\n";
const MB = Buffer.alloc(100_000, "a");
const dir = mkdtempSync(join(tmpdir(), "loge-import-"));
const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
let app: Awaited<ReturnType<typeof createApp>>["app"];
let me: Record<string, string>;
let server: Server;
let host = "";
const cookieOf = (r: Response) =>
  r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
const hits: string[] = [];
let sent = 0;
let ended: Promise<unknown> = Promise.resolve();

const to =
  (location: string, status = 302): RequestListener =>
  (_q, res) =>
    void res.writeHead(status, { Location: location }).end("moved");
const paths: Record<string, RequestListener> = {
  "/preset": (_q, res) => void res.end(PRESET),
  // relative to the folder, absolute path, other status codes
  "/share/a": to("b", 301),
  "/share/b": to("/share/c", 307),
  "/share/c": to("/preset", 308),
  "/loop": to("/loop"),
  "/file": to("file:///etc/hostname"),
  "/broken": to("http://"),
  "/nowhere": (_q, res) => void res.writeHead(302).end(),
  "/page": (_q, res) => void res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><p>Sign in"),
  "/to-page": to("/page"),
  "/missing": (_q, res) => void res.writeHead(404).end(),
  "/endless": (_q, res) => {
    ended = once(res, "close");
    const more = () => {
      while (!res.destroyed) {
        sent += MB.length;
        if (!res.write(MB)) return void res.once("drain", more);
      }
    };
    more();
  },
  "/hang": () => {},
  "/slow": (_q, res) => void setTimeout(() => res.writeHead(302, { Location: "/slow" }).end(), 120),
};
for (let i = 1; i <= 6; i++) paths[`/hop${i}`] = to(i === 1 ? "/preset" : `/hop${i - 1}`);

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    paths[req.url ?? ""]?.(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const made = await createApp(dir);
  app = made.app;
  const post = (path: string, body: unknown, cookie = "") =>
    app.request(path, { method: "POST", headers: { ...H, Cookie: cookie }, body: JSON.stringify(body) });
  const setup = cookieOf(await post("/api/setup/token", { token: made.auth.token() }));
  const admin = await post("/api/setup/admin", { user: "admin", password: "correct horse" }, setup);
  const { apiToken } = (await admin.json()) as { apiToken: string };
  me = { ...H, Cookie: cookieOf(admin), "X-Loge-Token": apiToken };
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const load = async (path: string) => {
  hits.length = 0;
  const r = await app.request("/api/sources/import", {
    method: "POST",
    headers: me,
    body: JSON.stringify({ url: `http://${host}${path}` }),
  });
  return { status: r.status, body: (await r.json()) as { error?: string; indexers?: { name: string }[] } };
};

it.each(["/preset", "/share/a", "/hop5"])("imports the preset behind %s", async (path) => {
  const { status, body } = await load(path);
  expect(body.error).toBeUndefined();
  expect(status).toBe(200);
  expect(body.indexers?.map((i) => i.name)).toEqual(["fixture-indexer"]);
});

it.each([
  ["/hop6", 502, "HOST: more than 5 redirects"],
  ["/loop", 502, "HOST: more than 5 redirects"],
  ["/file", 400, "the link leads to a file: address; http(s) URLs only"],
  ["/broken", 502, "HOST redirects to an invalid address"],
  ["/nowhere", 502, "HOST answered 302"],
  ["/missing", 502, "HOST answered 404"],
  ["/to-page", 502, "HOST answered with a web page, not a file"],
])("%s fails and says why", async (path, status, error) => {
  expect(await load(path)).toEqual({ status, body: { error: error.replace("HOST", host) } });
  expect(hits.length).toBeLessThanOrEqual(6);
});

it("stops reading an endless file at the limit and closes the connection", async () => {
  expect(await load("/endless")).toEqual({ status: 502, body: { error: `${host}: the file is larger than 1 MB` } });
  await ended;
  expect(sent).toBeLessThan(20_000_000); // the rest sat in socket buffers
});

it("has one time limit for all redirects, and names the host that did not answer", async () => {
  const late = `${host} did not answer within 0.3 seconds`;
  await expect(fetchPreset(`http://${host}/hang`, 300)).rejects.toThrow(late);
  hits.length = 0;
  await expect(fetchPreset(`http://${host}/slow`, 300)).rejects.toThrow(late);
  expect(hits.length).toBeLessThanOrEqual(3);
});

it("names a host that cannot be reached", async () => {
  await expect(fetchPreset("http://127.0.0.1:1/preset")).rejects.toThrow(/^127\.0\.0\.1:1: ./);
});
