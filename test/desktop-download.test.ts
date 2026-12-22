import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { download } from "../scripts/desktop/download.ts";

type Answer = number | "drop" | "cut";
let close = () => {};
afterEach(() => close());

/** A server that gives these answers in turn, then the file. */
async function server(...answers: Answer[]) {
  const seen = { requests: 0 };
  const s = createServer((req, res) => {
    const a = answers[seen.requests++];
    if (a === "drop") req.socket.destroy();
    else if (a === "cut") {
      res.writeHead(200, { "content-length": "100" });
      res.write("half", () => req.socket.destroy());
    } else if (a) res.writeHead(a).end("no");
    else res.end("the file");
  });
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", done));
  close = () => {
    s.closeAllConnections();
    s.close();
  };
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/f`, seen };
}
const quiet = () => {};

describe("download", () => {
  it("tries again after a dropped connection, a file cut short and a 503", async () => {
    const { url, seen } = await server("drop", "cut", 503);
    const said: string[] = [];
    expect((await download(url, [1, 1, 1], (m) => said.push(m))).toString()).toBe("the file");
    expect(seen.requests).toBe(4);
    expect(said).toHaveLength(3);
    expect(said[2]).toContain("HTTP 503");
  });

  it("gives up after the last wait, and says why", async () => {
    const { url, seen } = await server("drop", "drop", "drop");
    await expect(download(url, [1, 1], quiet)).rejects.toThrow(/\/f: fetch failed \(.+\)/);
    expect(seen.requests).toBe(3);
  });

  it("does not ask again for a file that is not there", async () => {
    const { url, seen } = await server(404);
    await expect(download(url, [1, 1], quiet)).rejects.toThrow("HTTP 404");
    expect(seen.requests).toBe(1);
  });
});
