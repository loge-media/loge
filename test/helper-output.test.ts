// Helper containers write down what they print, whatever the daemon's default log driver is, and a helper whose output
// cannot be read is a failure (#41).
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Docker } from "../src/docker.ts";
import { helperApi } from "../src/tailscale.ts";

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

const frame = (text: string) => {
  const head = Buffer.alloc(8);
  head[0] = 1;
  head.writeUInt32BE(Buffer.byteLength(text), 4);
  return Buffer.concat([head, Buffer.from(text)]);
};

/** A daemon with one helper that exits with `code`; its log answers `logs`. */
async function daemon(logs: { status: number; body: Buffer | string }, code = 0) {
  const socket = join(mkdtempSync(join(tmpdir(), "loge-helper-")), "docker.sock");
  const seen: { created?: { HostConfig: { LogConfig?: { Type: string } } }; removed: boolean } = { removed: false };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const url = req.url ?? "";
    if (url.endsWith("/version")) return res.end(JSON.stringify({ ApiVersion: "1.47", MinAPIVersion: "1.24" }));
    if (url.includes("/containers/create")) {
      seen.created = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.statusCode = 201;
      return res.end(JSON.stringify({ Id: "abc" }));
    }
    if (url.endsWith("/wait")) return res.end(JSON.stringify({ StatusCode: code }));
    if (url.includes("/logs?")) {
      res.statusCode = logs.status;
      return res.end(logs.body);
    }
    if (req.method === "DELETE") seen.removed = true;
    res.statusCode = 204;
    res.end();
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(socket, r));
  return { docker: new Docker(socket), seen };
}

const unreadable = {
  status: 501,
  body: JSON.stringify({ message: "configured logging driver does not support reading" }),
};
const plain =
  "cannot read the output of a helper container (log driver json-file): 501 configured logging driver does not support reading";

describe("runOnce", () => {
  it("asks for a log driver it can read from, and returns the output", async () => {
    const { docker, seen } = await daemon({ status: 200, body: frame("hello\n") });
    expect(await docker.runOnce("busybox", ["true"], [])).toEqual({ code: 0, output: "hello\n" });
    expect(seen.created?.HostConfig.LogConfig?.Type).toBe("json-file");
  });

  it("fails when the output cannot be read, and still removes the helper", async () => {
    const { docker, seen } = await daemon(unreadable);
    await expect(docker.runOnce("busybox", ["true"], [])).rejects.toThrow(plain);
    expect(seen.removed).toBe(true);
  });
});

describe("the Tailscale helper", () => {
  const ask = (docker: Docker) =>
    helperApi(docker, "loge", "/run/tailscale/tailscaled.sock")({ method: "GET", path: "/" });

  it("asks for a log driver it can read from, and returns the answer", async () => {
    const answer = { status: 200, headers: {}, body: "{}" };
    const { docker, seen } = await daemon({ status: 200, body: frame(JSON.stringify(answer)) });
    expect(await ask(docker)).toEqual(answer);
    expect(seen.created?.HostConfig.LogConfig?.Type).toBe("json-file");
  });

  it("names the reason when the output cannot be read, whatever the exit code", async () => {
    for (const code of [0, 1]) {
      const { docker, seen } = await daemon(unreadable, code);
      await expect(ask(docker)).rejects.toThrow(plain);
      expect(seen.removed).toBe(true);
    }
  });
});
