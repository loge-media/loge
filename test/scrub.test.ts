// What a copied log may hold: no key, password, token or debrid link, however it was written.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { parseConfig } from "../src/config.ts";
import { logCleaner, scrub, scrubLog, secretValues } from "../src/scrub.ts";

const PASS = 'Tr&b "7/x+ü z';
const at = "2026-12-26T12:00:00.123456789Z ";

describe("a secret Loge knows", () => {
  it.each([
    ["as it is", PASS],
    ["percent-encoded", encodeURIComponent(PASS)],
    ["percent-encoded in lower case", encodeURIComponent(PASS).replace(/%../g, (x) => x.toLowerCase())],
    ["percent-encoded twice", encodeURIComponent(encodeURIComponent(PASS))],
    ["as form data", new URLSearchParams({ x: PASS }).toString().slice(2)],
    ["in JSON", JSON.stringify(PASS).slice(1, -1)],
    ["in JSON inside JSON", JSON.stringify(JSON.stringify(PASS)).slice(3, -3)],
    ["over two lines", `${PASS.slice(0, 5)}\n${PASS.slice(5)}`],
    ["over three lines of a Docker log", `${PASS.slice(0, 3)}\n${at}${PASS.slice(3, 8)}\r\n${at}  ${PASS.slice(8)}`],
    ["over two lines of a run log", `${PASS.slice(0, 5)}\n[  12s] ${PASS.slice(5)}`],
    ["encoded, and cut inside", `${encodeURIComponent(PASS.slice(0, 5))}\n${at}${encodeURIComponent(PASS.slice(5))}`],
    ["in a line Docker cut after 16 KB", `${PASS.slice(0, 5)}${at}${PASS.slice(5)}`],
    ["with a colour before it", `\u001b[32m${PASS}\u001b[0m`],
  ])("%s", (_, written) => {
    expect(scrubLog(`${at}before ${written} after`, [PASS])).toBe(`${at}before *** after`);
  });

  it("comes from secrets/, the key files and the options of a source", () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-scrub-"));
    mkdirSync(join(dir, "secrets"));
    writeFileSync(join(dir, "secrets/radarr.apikey"), "known-one\n");
    writeFileSync(join(dir, "debrid.key"), "known-two\n");
    const config = parseConfig({
      version: 1,
      storage: { media: "/m", downloads: "/m/dl" },
      sources: {
        debrid: { provider: "example", keyFile: join(dir, "debrid.key") },
        indexers: [{ name: "example-indexer", fields: { passkey: "known-three", sort: "newest first" } }],
        streamAddons: [{ type: "example-addon", options: { nested: { apiKey: "known-four" } } }],
      },
    });
    const all = secretValues(dir, config);
    expect(all).toEqual(expect.arrayContaining(["known-one", "known-two", "known-three", "known-four"]));
    expect(all).not.toContain("newest first");
    const url = "https://push.example/my-own-topic";
    const alerts = secretValues(dir, { ...config, notify: { url } });
    expect(scrub(`no answer from ${url}`, alerts)).not.toContain("my-own-topic");
  });

  it("is known at once when it is new, and without a usable loge.yaml", () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-scrub-"));
    mkdirSync(join(dir, "secrets"));
    writeFileSync(join(dir, "loge.yaml"), "version: [1\n");
    const clean = logCleaner(dir);
    expect(clean("it is brand-new")).toBe("it is brand-new");
    writeFileSync(join(dir, "secrets/a.key"), "brand-new\n");
    expect(clean("it is brand-new")).toBe("it is ***");
    writeFileSync(
      join(dir, "loge.yaml"),
      stringify({ version: 1, storage: { media: "/m", downloads: "/m/dl" }, admin: { passwordFile: join(dir, "pw") } }),
    );
    writeFileSync(join(dir, "pw"), "admins-own\n");
    expect(logCleaner(dir)("it is admins-own")).toBe("it is ***");
  });
});

describe("a secret Loge does not know", () => {
  const KEY = "s3cr3t-Value";
  it.each([
    [`GET /api?t=search&apikey=${KEY}&q=example`, "GET /api?t=search&apikey=***&q=example"],
    [`GET /api?t=search&key=${KEY}&q=example`, "GET /api?t=search&key=***&q=example"],
    [`{"password": "${KEY} with, more; words", "x": 1}`, '{"password": "***", "x": 1}'],
    [`{\\"apiKey\\":\\"${KEY}\\",\\"x\\":1}`, '{\\"apiKey\\":\\"***\\",\\"x\\":1}'],
    [`run --password ${KEY} --api-key=${KEY} x`, "run --password *** --api-key=*** x"],
    [`PASS=${KEY}, sid=${KEY}`, "PASS=***, sid=***"],
    [`<ApiKey>${KEY}</ApiKey><Port>1</Port>`, "<ApiKey>***</ApiKey><Port>1</Port>"],
    [`next=%2Fapi%3Fapikey%3D${KEY} done`, "next=%2Fapi%3Fapikey%3D*** done"],
    [`X-Api-Key: ${KEY}`, "X-Api-Key: ***"],
    [`apikey=${at}${KEY} x`, "apikey=*** x"],
    [`token:\n${at}${KEY}`, `token:\n${at}***`],
    [`-H Authorization: Bearer ${KEY}`, "-H Authorization: ***"],
    [`Cookie: a=${KEY}; b=${KEY}`, "Cookie: ***"],
    [`sent Bearer ${KEY}`, "sent Bearer ***"],
    [`postgres://me:${KEY}@db/x`, "postgres://***@db/x"],
    ["using key 0f1e2d3c4b5a69788796a5b4c3d2e1f0 now", "using key *** now"],
    ["user 0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0 now", "user *** now"],
    ["got eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIx.c2ln now", "got *** now"],
    ["-----BEGIN PRIVATE KEY-----\nabc\ndef\n-----END PRIVATE KEY-----\nnext", "***\nnext"],
  ])("%s", (line, shown) => {
    expect(scrubLog(line, [])).toBe(shown);
  });
});

describe("links", () => {
  it.each([
    ["GET https://cdn7.example.org/d/AB12/Film.mkv 200", "GET https://cdn7.example.org/*** 200"],
    ["(https://cdn7.example.org/d/AB12/Film.mkv).", "(https://cdn7.example.org/***)."],
    [`{"url":"https:\\/\\/cdn7.example.org\\/d\\/AB12\\/Film.mkv"}`, '{"url":"https://cdn7.example.org/***"}'],
    ["open?to=https%3A%2F%2Fcdn7.example.org%2Fd%2FAB12&x=1", "open?to=https://***&x=1"],
    ["open?to=https%253A%252F%252Fcdn7.example.org%252Fd%252FAB12", "open?to=https://***"],
    [
      `https://cdn7.example.org/d/AB12\n${at}CD34/Film.mkv\n${at}next line`,
      `https://cdn7.example.org/***\n${at}next line`,
    ],
    ["resolved cdn7.some-debrid.example/d/AB12/x", "resolved cdn7.some-debrid.example/***"],
    ["at cdn7.example.org/d/AB12/Film.mkv now", "at cdn7.example.org/*** now"],
    ["at //cdn7.example.org/d/AB12 now", "at //cdn7.example.org/*** now"],
    ["GET /d/ABCDE12345FGH/Film.mkv", "GET /d/***/Film.mkv"],
    ["GET /stremio/me/eyJ.abc/stream/movie/x.json 200", "GET /stremio/*** 200"],
    ["http://aiostreams:3000/api/v1/debrid/playback/abc/1/Film.mkv", "http://aiostreams:3000/api/v1/debrid/***"],
    ["add magnet:?xt=urn:btih:abc&tr=http%3A%2F%2Ft.example now", "add magnet:*** now"],
    ["http://u:p@radarr:7878/api/v3/movie?page=1&key=abc", "http://radarr:7878/api/v3/movie?page=1&key=***"],
  ])("%s", (line, shown) => {
    expect(scrubLog(line, [])).toBe(shown);
  });
});

describe("what a log is read for", () => {
  it.each([
    "2026-12-26T12:00:00.123456789Z [Info] Bootstrap: Starting Radarr - /app/radarr/bin/Radarr - Version 6.4.4.10685",
    "[Warn] HttpClient: GET http://prowlarr:9696/1/api?t=search 503 (120 ms)",
    "[Error] Indexer example: request timed out after 100 s: https://indexer.example.org",
    "Import failed: /downloads/movies/Example.Film.2019.1080p/example.mkv does not exist",
    "[  12s] radarr: root folder",
    "pulled example/app@sha256:0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
    "token: null, retries: 3",
  ])("stays: %s", (line) => {
    expect(scrubLog(line, ["another-secret"])).toBe(line);
  });

  it("5000 lines take no noticeable time", () => {
    const secrets = Array.from({ length: 30 }, (_, i) => `secret-value-number-${i}-abcdef0123456789`);
    const text = Array.from(
      { length: 5000 },
      (_, i) => `${at}[Info] Line ${i} of a log: GET http://radarr:7878/api/v3/movie?page=${i} took ${i} ms, all fine`,
    ).join("\n");
    // the processor's time, not the clock's: other test files run at the same time
    const before = process.cpuUsage();
    scrubLog(text, secrets);
    expect(process.cpuUsage(before).user / 1000).toBeLessThan(3000);
  });

  it("doctor's own texts keep their addresses", () => {
    expect(scrub("see https://login.tailscale.com/admin/dns", [])).toBe("see https://login.tailscale.com/admin/dns");
  });
});
