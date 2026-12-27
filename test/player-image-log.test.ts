// Posters whose browser goes away before they are through (src/player/routes/image.ts), over real connections: the web
// server logs what a body fails with, and somebody leaving a page is no error.
import { once } from "node:events";
import { createServer, get, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { upstreamFetch } from "../src/player/http.ts";
import { sendImage } from "../src/player/routes/image.ts";
import type { AppEnv } from "../src/player/services.ts";

const closing: (() => void)[] = [];
afterEach(() => {
  for (const close of closing.splice(0)) close();
  vi.restoreAllMocks();
});
const portOf = (s: { address(): unknown }) => (s.address() as AddressInfo).port;

/** A picture that never ends by itself, the player's route for it, and a browser that has its first bytes. */
async function halfway() {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  let upstream: ServerResponse | undefined;
  const pictures: Server = createServer((_, res) => {
    upstream = res;
    res.writeHead(200, { "Content-Type": "image/png", "Content-Length": 1_000_000 });
    res.write("PNGDATA");
  }).listen(0, "127.0.0.1");
  await once(pictures, "listening");
  const app = new Hono<AppEnv>();
  app.get("/poster", async (c) =>
    sendImage(
      c,
      await upstreamFetch(fetch, "tmdb", `http://127.0.0.1:${portOf(pictures)}/`, {
        timeoutMs: 10_000,
        signal: c.req.raw.signal,
      }),
    ),
  );
  const player = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  closing.push(
    () => player.close(),
    () => pictures.close(),
    () => pictures.closeAllConnections(),
  );
  if (!player.listening) await once(player, "listening");
  const browser = get({ port: portOf(player), host: "127.0.0.1", path: "/poster", agent: false });
  browser.on("error", () => {});
  const [res] = (await once(browser, "response")) as [IncomingMessage];
  const ended = new Promise<string>((r) => {
    res.on("error", () => r("broken off")).on("end", () => r("whole"));
  });
  await once(res, "data");
  return { errors, browser, ended, upstream: upstream as ServerResponse };
}

it("says nothing when the browser goes away, and lets go of the picture", async () => {
  const p = await halfway();
  const letGo = once(p.upstream, "close");
  p.browser.destroy();
  await letGo;
  // the web server would have said it by now
  await new Promise((r) => setTimeout(r, 100));
  expect(p.errors.mock.calls).toEqual([]);
});

it("still says when the picture breaks off, and does not pass it off as whole", async () => {
  const p = await halfway();
  p.upstream.destroy();
  expect(await p.ended).toBe("broken off");
  await expect.poll(() => p.errors.mock.calls.length).toBe(1);
  expect(p.errors.mock.calls[0]?.[0]).toBeInstanceOf(Error);
});
