// The one message about a job that stays red or works again (#3), against a receiver of our own.
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { parseConfig } from "../src/config.ts";
import { type Ctx, WARNING } from "../src/ctx.ts";
import { jobStates, runJob } from "../src/jobs.ts";
import { messageFor, notify, notifyJob, notifyState } from "../src/notify.ts";
import { Store } from "../src/secrets.ts";

const TITLE = "Keep favourites";
const base = { version: 1, storage: { media: "/m", downloads: "/m/dl" } };
let server: Server;
let url = "";
let answer = 200;
let hang = false;
let got: { headers: IncomingHttpHeaders; path?: string; text: string }[] = [];
beforeEach(async () => {
  got = [];
  answer = 200;
  hang = false;
  server = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    got.push({ headers: req.headers, path: req.url, text });
    if (hang) return;
    res.statusCode = answer;
    res.end("topic-secret");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/topic-secret`;
});
afterEach(() => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  server.close();
});

function install(config: object = { notify: { url } }) {
  const dir = mkdtempSync(join(tmpdir(), "loge-notify-"));
  const save = (more: object) => writeFileSync(join(dir, "loge.yaml"), stringify({ ...base, ...more }));
  save(config);
  const store = new Store(dir);
  const ctx = async () => ({ container: () => ({}) }) as unknown as Ctx;
  /** F: failed, S: skipped, W: ok with a warning, O: ok */
  const play = async (results: string) => {
    for (const r of results)
      await runJob(
        dir,
        store,
        {
          id: "favourites",
          title: TITLE,
          everyMinutes: 5,
          needs: [],
          run: async () => {
            if (r === "F") throw new Error("Example Film of dora could not be kept");
            return { status: r === "S" ? "skipped" : "ok", detail: r === "W" ? `${WARNING}Example Film` : "fine" };
          },
        },
        () => {},
        ctx,
      );
    return got.map((g) => g.headers.title);
  };
  return { dir, store, save, play };
}
const FAILED = `Loge: ${TITLE} failed`;
const WORKS = `Loge: ${TITLE} works again`;
const WARNS = `Loge: ${TITLE} has a warning`;

describe("messages about jobs", () => {
  it.each([
    ["O", []],
    ["OFO", []], // one failure that the next try makes good
    ["OFF", [FAILED]],
    ["FFFFF", [FAILED]],
    ["FFO", [FAILED, WORKS]],
    ["FFSO", [FAILED, WORKS]],
    ["FFOOFFOFFFO", [FAILED, WORKS]], // back and forth: once a day
    ["WWW", [WARNS]],
    ["WOWOW", [WARNS]],
    ["FFW", [FAILED, WORKS]],
  ])("%s", async (results, titles) => {
    expect(await install().play(results)).toEqual(titles);
  });

  it("name the job, and neither the detail with its titles and people nor the address", async () => {
    await install().play("FFO");
    for (const g of got) {
      expect(`${g.headers.title} ${g.text}`).not.toMatch(/Example|dora|topic-secret/);
      expect(g.text).toContain(TITLE);
      expect(g.headers["content-type"]).toBe("text/plain; charset=utf-8");
    }
  });

  it("are off without notify.url, and start afresh when it comes back", async () => {
    const i = install({});
    expect(await i.play("OFFFO")).toEqual([]);
    expect(notifyState(i.store)).toEqual({});
    i.save({ notify: { url } });
    expect(await i.play("FF")).toEqual([FAILED]);
    i.save({});
    await i.play("F");
    i.save({ notify: { url } });
    expect(await i.play("O")).toEqual([FAILED]);
  });

  it("a red one comes again a day later", () => {
    const now = Date.parse("2026-01-02T12:00:00Z");
    const s = { at: "", status: "failed" as const, failures: 2 };
    const told = { level: "green" as const, red: new Date(now).toISOString() };
    expect(messageFor(TITLE, s, told, now + 23 * 3_600_000)).toBeUndefined();
    expect(messageFor(TITLE, s, told, now + 25 * 3_600_000)?.title).toBe(FAILED);
  });
});

describe("a receiver that does not take it", () => {
  it("leaves the job's result alone, is logged without the address, and gets the message later", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const { store, play } = install();
    answer = 403;
    await play("FF");
    expect(jobStates(store).favourites).toMatchObject({ status: "failed", failures: 2 });
    expect(notifyState(store).last).toMatchObject({ ok: false, detail: "the receiver answered 403" });
    expect(said.mock.calls.flat().join()).toBe("message about job favourites not sent: the receiver answered 403");
    answer = 200;
    got = [];
    expect(await play("F")).toEqual([FAILED]);
    expect(notifyState(store).last).toMatchObject({ ok: true });
  });

  it("does not wait for a slow one, nor fail on one that is gone", async () => {
    hang = true;
    expect(await notify(url, "t", "x", 50)).toBe("the receiver did not answer");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { dir, store } = install({ notify: { url: "http://127.0.0.1:1/topic-secret" } });
    const s = { at: new Date().toISOString(), status: "failed" as const, failures: 2 };
    await notifyJob(join(dir, "loge.yaml"), store, { id: "a", title: "A" }, s, 500);
    expect(notifyState(store).last?.ok).toBe(false);
    expect(JSON.stringify(notifyState(store))).not.toContain("topic-secret");
  });

  it("a login in the address goes as a header", async () => {
    expect(await notify(url.replace("//", "//dora:p%40ss@"), "t", "x")).toBeUndefined();
    expect(got[0]?.headers.authorization).toBe(`Basic ${Buffer.from("dora:p@ss").toString("base64")}`);
  });
});

it("notify.url has to be a web address", () => {
  for (const bad of ["ftp://push.example/x", "push.example/x", ""])
    expect(() => parseConfig({ ...base, notify: { url: bad } })).toThrow(
      /notify\.url: must be an address that starts with http:\/\/ or https:\/\//,
    );
  expect(parseConfig({ ...base, notify: { url: "https://push.example/loge-alerts" } }).notify?.url).toContain("push");
});
