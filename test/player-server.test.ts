// `runPlayer`: the real listeners from the environment, on loopback and random ports.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { PublicConfigSchema } from "../src/player/contracts.ts";
import { DEFAULT_DIST, distDir, runPlayer } from "../src/player/server.ts";
import { TOKEN, testSettings } from "./fakes/jellyfin.ts";

async function freePort(): Promise<number> {
  const { createServer } = await import("node:net");
  return new Promise((resolve) => {
    const srv = createServer().listen(0, "127.0.0.1", () => {
      const a = srv.address();
      srv.close(() => resolve(typeof a === "object" && a ? a.port : 0));
    });
  });
}

describe("runPlayer", () => {
  it("finds the built SPA next to the source as a file path, also on Windows", () => {
    expect(distDir("file:///C:/Program%20Files/Loge/src/player/server.ts", true)).toBe(
      "C:\\Program Files\\Loge\\player\\dist\\",
    );
    expect(distDir("file:///opt/loge/src/player/server.ts", false)).toBe("/opt/loge/player/dist/");
    expect(DEFAULT_DIST.endsWith(`${join("player", "dist")}${sep}`)).toBe(true);
  });

  it("refuses to start without a long enough token", async () => {
    await expect(runPlayer({ LOGE_PLAYER_TOKEN: "short" })).rejects.toThrow(/LOGE_PLAYER_TOKEN/);
    await expect(runPlayer({})).rejects.toThrow(/LOGE_PLAYER_TOKEN/);
  });

  it("boots, answers on both listeners, keeps /internal off the public one, and stops", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-player-run-"));
    const dist = join(dir, "dist");
    mkdirSync(join(dist, "assets"), { recursive: true });
    writeFileSync(join(dist, "index.html"), "<!doctype html><title>player</title>");
    writeFileSync(join(dist, "assets", "app-abc123.js"), "console.log(1)");
    const [port, internalPort] = [await freePort(), await freePort()];
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    let player: Awaited<ReturnType<typeof runPlayer>>;
    try {
      player = await runPlayer({
        LOGE_PLAYER_TOKEN: TOKEN,
        LOGE_PLAYER_PORT: String(port),
        LOGE_PLAYER_INTERNAL_PORT: String(internalPort),
        LOGE_PLAYER_HOST: "127.0.0.1",
        LOGE_PLAYER_DATA: dir,
        LOGE_PLAYER_DIST: dist,
      });
    } finally {
      process.stdout.write = write;
    }
    try {
      const start = out.join("");
      expect(start).toContain('"msg":"player.start"');
      expect(start).not.toContain(TOKEN);
      const base = `http://127.0.0.1:${port}`;
      const live = await fetch(`${base}/api/health/live`);
      expect(await live.json()).toEqual({ ok: true });
      // longer than Caddy's two minutes: on a slow line the last answer may still be on its way for a while
      expect(live.headers.get("keep-alive")).toBe("timeout=130");
      const config = async () => PublicConfigSchema.parse(await (await fetch(`${base}/api/config`)).json());
      expect((await config()).configured).toBe(false);
      expect((await fetch(`${base}/internal/health`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(
        404,
      );

      const internal = `http://127.0.0.1:${internalPort}`;
      const put = await fetch(`${internal}/internal/config`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(testSettings()),
      });
      expect(put.status).toBe(200);
      expect((await config()).configured).toBe(true);

      const page = await fetch(`${base}/films`);
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(await page.text()).toContain("<title>player</title>");
      const asset = await fetch(`${base}/assets/app-abc123.js`);
      expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);

      // An encoded dot segment is never resolved into another path: node-server refuses it, before the allowlist would.
      const raw = await new Promise<number>((resolve, reject) => {
        import("node:http").then(({ request }) => {
          const req = request(
            { host: "127.0.0.1", port, path: "/jf/Items/%2e%2e/System/Info", method: "GET" },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", reject);
          req.end();
        });
      });
      expect(raw).toBe(400);
    } finally {
      await player.close();
    }
    await expect(fetch(`http://127.0.0.1:${port}/api/health/live`)).rejects.toThrow();
  });
});
