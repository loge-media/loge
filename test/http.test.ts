// src/http.ts against a local server: web pages in place of an API's answer (#47) and the size limit (#25).
import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpError, http, json, TooLargeError } from "../src/http.ts";

let answer: RequestListener = () => {};
let server: Server;
let url = "";
beforeAll(async () => {
  server = createServer((req, res) => answer(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const send = (body: string, type?: string, status = 200) => {
  answer = (_req, res) => res.writeHead(status, type ? { "Content-Type": type } : {}).end(body);
};

describe("json()", () => {
  it.each([
    ["a doctype", "\n <!DOCTYPE html><html><body>app</body></html>", undefined],
    ["an <html> tag sent as JSON", "<HTML lang=en></HTML>", "application/json"],
    ["text/html without a doctype", "<head><title>Sign in</title></head>", "text/html; charset=utf-8"],
  ])("refuses a web page: %s", async (_what, body, type) => {
    send(body, type);
    const e = await json(`${url}/api/v3/rootfolder?apikey=fixture`).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect(e).toMatchObject({ status: 200, body });
    expect((e as Error).message).toMatch(/^GET \/api\/v3\/rootfolder → 200 but an HTML page instead of JSON/);
  });

  it("refuses one for a call whose answer nobody reads", async () => {
    send("<!doctype html><div id=root></div>", "text/html");
    await expect(json(`${url}/Startup/Complete`, { method: "POST" })).rejects.toThrow("POST /Startup/Complete → 200");
  });

  it.each([
    ["plain text", "OK", "text/plain", 200, "OK"],
    ["plain text sent as text/html", "OK", "text/html", 200, "OK"],
    ["JSON", '{"a":1}', "application/json", 200, { a: 1 }],
    ["JSON sent as text/html, with a tag in it", '{"a":"<b>"}', "text/html", 200, { a: "<b>" }],
    ["an empty body sent as text/html", "", "text/html; charset=utf-8", 200, undefined],
    ["204", "", "text/html; charset=utf-8", 204, undefined],
  ])("still takes %s", async (_what, body, type, status, want) => {
    send(body, type, status);
    expect(await json(url)).toEqual(want);
  });
});

describe("http() with maxBytes", () => {
  it("reads a body up to the limit, and characters split between chunks", async () => {
    answer = (_req, res) => {
      const text = Buffer.from("aé");
      res.write(text.subarray(0, 2));
      setTimeout(() => res.end(text.subarray(2)), 20);
    };
    expect((await http(url, { maxBytes: 3 })).text).toBe("aé");
    await expect(http(url, { maxBytes: 2 })).rejects.toThrow(TooLargeError);
  });

  it("goes by Content-Length before the body arrives", async () => {
    answer = (_req, res) => {
      res.writeHead(200, { "Content-Length": 5_000_000 });
      res.flushHeaders(); // and never a body
    };
    await expect(http(url, { maxBytes: 1_000_000, timeoutMs: 5000 })).rejects.toThrow("the file is larger than 1 MB");
  });

  it("without it, neither limits nor follows a redirect", async () => {
    answer = (_req, res) => res.writeHead(302, { Location: "/x" }).end("x".repeat(1_500_000));
    const res = await http(url);
    expect(res.status).toBe(302);
    expect(res.text).toHaveLength(1_500_000);
  });
});
