// src/http.ts against a local server: web pages in place of an API's answer (#47), what an error says (#27) and the size limit (#25).
import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorText, HttpError, http, json, TooLargeError } from "../src/http.ts";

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

describe("errorText() (#27)", () => {
  it.each([
    ["errorMessage", '{"errorMessage":"no such profile","title":"x"}', "no such profile"],
    ["message", '{"message":"Unauthorized","statusCode":401}', "Unauthorized"],
    [
      "a list from an *arr app",
      '[{"propertyName":"Path","errorMessage":"Path is taken"},{"errorMessage":"Name is taken"}]',
      "Path is taken; Name is taken",
    ],
    [
      "an address with a key",
      '{"message":"GET http://nas:1/api?apikey=fixture&x=1 failed"}',
      "GET http://nas:1/api?apikey=***&x=1 failed",
    ],
  ])("picks the message from JSON: %s", (_what, body, want) => {
    expect(errorText(body)).toBe(want);
  });

  it.each([
    [
      "its title",
      "<html>\r\n<head><title>502 Bad Gateway</title></head><body>…</body></html>",
      'HTML page "502 Bad Gateway"',
    ],
    [
      "entities and line breaks",
      "<!DOCTYPE html><title data-x>\n  Tom &amp; Jerry&#39;s&nbsp;&#x2014;\n Error &unknown; &#9999999;\n</title>",
      `HTML page "Tom & Jerry's — Error &unknown; &#9999999;"`,
    ],
    ["a long title cut", `<!doctype html><title>${"x".repeat(500)}</title>`, `HTML page "${"x".repeat(120)}"`],
    ["no title", "<!doctype html><body><h1>Oops</h1></body>", "an HTML page"],
    ["an empty title", "<!doctype html><title> </title>", "an HTML page"],
  ])("names a web page: %s", (_what, body, want) => {
    expect(errorText(body)).toBe(want);
  });

  it.each([
    ["/login?apikey=x", "/login?apikey=***"],
    ["/login?returnUrl=%2Fapi%3Fapikey%3Dfixture&rd=1", "/login?returnUrl=***&rd=***"],
    ["/login?fixture", "/login?***"],
    ["https://dora:fixture@example.org/login#token=fixture", "https://example.org/login"],
    ["//u:fixture@example.org/", "//example.org/"],
    ["/a;jsessionid=fixture/b", "/a/b"],
    ["/stremio/0123456789abcdef0123456789abcdef/manifest.json", "/stremio/***/manifest.json"],
    ["/web/index.html", "/web/index.html"],
  ])("names a redirect's target without its secrets: %s", (location, want) => {
    const headers = new Headers({ Location: location });
    expect(errorText("", headers)).toBe(`redirected to ${want}`);
    // many servers send the address in a short page or text as well
    expect(errorText(`<html><title>Moved</title><a href="${location}">`, headers)).toBe(`redirected to ${want}`);
    expect(errorText(`Found. Redirecting to ${location}`, headers)).toBe(`redirected to ${want}`);
  });

  it("puts plain text on one line, without keys", () => {
    expect(errorText("first line\r\n\tsecond  line\n")).toBe("first line second line");
    expect(errorText("bad address /x?access_token=fixture\nbye")).toBe("bad address /x?access_token=*** bye");
    expect(errorText("no answer from http://dora:fixture@example.org/x")).toBe("no answer from http://example.org/x");
    expect(errorText("see /login?returnUrl=%2Fapi%3Fapikey%3Dfixture%26a%3D1")).toBe(
      "see /login?returnUrl=%2Fapi%3Fapikey%3D***%26a%3D1",
    );
    expect(errorText("x".repeat(500))).toHaveLength(300);
    expect(errorText("")).toBe("");
  });

  it("is what json() says", async () => {
    answer = (_req, res) => res.writeHead(302, { Location: "/login?apikey=x" }).end();
    await expect(json(`${url}/api/v3/tag`)).rejects.toThrow(
      /^GET \/api\/v3\/tag → 302 redirected to \/login\?apikey=\*\*\*$/,
    );
    const page = "<html><head><title>502 Bad Gateway</title></head></html>";
    send(page, "text/html", 502);
    const e = await json(`${url}/x`).catch((x: unknown) => x);
    expect(e).toMatchObject({ status: 502, body: page, message: 'GET /x → 502 HTML page "502 Bad Gateway"' });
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
