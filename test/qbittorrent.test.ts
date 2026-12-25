// qBittorrent keeps what the user set there when its container is made anew (#29), and follows the downloads folder.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import { untarFirst } from "../src/docker.ts";
import { Store } from "../src/secrets.ts";
import { mergeQbitConf, preseedQbit, qbittorrent } from "../src/wire/downloads.ts";

const SESSION = { DefaultSavePath: "/media/downloads", GlobalMaxRatio: "1" };
const LOGIN = { Port: "8081", Username: "admin", Password_PBKDF2: '"@ByteArray(new:hash)"', CSRFProtection: "false" };

const VARIANT = "Downloads\\ScanDirsV2=@Variant(\\0\\0\\0\\x1c\\0\\0\\0\\0)";
/** As qBittorrent up to 5.2 keeps it. */
const OLDER = `[BitTorrent]
Session\\DefaultSavePath=/media/elsewhere
Session\\GlobalMaxRatio=2.5
Session\\GlobalUPSpeedLimit=500
Session\\Interface=wg0

[Preferences]
${VARIANT}
WebUI\\Password_PBKDF2="@ByteArray(old:hash)"
WebUI\\Port=9999
WebUI\\PortExtra=1
WebUI\\Username=someone

[RSS]
AutoDownloader\\DownloadRepacks=true
Port=5
`;
/** And from 5.3 on, after its first start with the file above. */
const NEWER = `[BitTorrent]
Session\\GlobalUPSpeedLimit=500

[Meta]
MigrationVersion=12

[Preferences]
Connection\\ResolvePeerCountries=true

[WebUI]
Password_PBKDF2="@ByteArray(old:hash)"
Port=8081
Username=someone
`;

describe("qBittorrent.conf", () => {
  it("without a file (or an empty one) is what a first start needs", () => {
    const first = [
      "[BitTorrent]",
      "Session\\DefaultSavePath=/media/downloads",
      "Session\\GlobalMaxRatio=1",
      "",
      "[Preferences]",
      "WebUI\\Port=8081",
      "WebUI\\Username=admin",
      'WebUI\\Password_PBKDF2="@ByteArray(new:hash)"',
      "WebUI\\CSRFProtection=false",
      "",
    ].join("\n");
    expect(mergeQbitConf(undefined, SESSION, LOGIN)).toBe(first);
    expect(mergeQbitConf("\n", SESSION, LOGIN)).toBe(first);
  });

  it("with one, only Loge's login changes: every other line stays as it was", () => {
    const got = mergeQbitConf(OLDER, SESSION, LOGIN);
    expect(got).toBe(
      OLDER.replace("[Preferences]\n", "[Preferences]\nWebUI\\CSRFProtection=false\n")
        .replace('"@ByteArray(old:hash)"', '"@ByteArray(new:hash)"')
        .replace("WebUI\\Port=9999", "WebUI\\Port=8081")
        .replace("Username=someone", "Username=admin"),
    );
    expect(got).toContain(VARIANT);
    expect(mergeQbitConf(got, SESSION, LOGIN)).toBe(got);
  });

  it("writes to the section qBittorrent 5.3 moved the login to, which is the only one it reads then", () => {
    const got = mergeQbitConf(NEWER, SESSION, LOGIN);
    expect(got).toBe(
      NEWER.replace("[WebUI]\n", "[WebUI]\nCSRFProtection=false\n")
        .replace("old:hash", "new:hash")
        .replace("Username=someone", "Username=admin"),
    );
    expect(mergeQbitConf(got, SESSION, LOGIN)).toBe(got);
  });

  it("adds a missing section at the end, once", () => {
    const got = mergeQbitConf("[BitTorrent]\nSession\\Interface=wg0\n", SESSION, LOGIN);
    expect(got).toMatch(/^\[BitTorrent\]\nSession\\Interface=wg0\n\n\[Preferences\]\nWebUI\\Port=8081\n/);
    expect(got).not.toContain("GlobalMaxRatio");
    expect(mergeQbitConf(got, SESSION, LOGIN)).toBe(got);
  });
});

function ctxOf(url = "", docker: unknown = undefined, downloads = "/srv/media/downloads"): Ctx {
  const store = new Store(mkdtempSync(join(tmpdir(), "loge-qbit-")));
  const config = parseConfig({ version: 1, storage: { media: "/srv/media", downloads } });
  return {
    config,
    store,
    secrets: new Secrets(store, config),
    url: () => url,
    docker,
    log: () => {},
  } as unknown as Ctx;
}

describe("before a new container starts", () => {
  const written: { path: string; text: string }[] = [];
  const dockerWith = (readFile: () => Promise<Buffer | null>) => ({
    readFile: async (_id: string, path: string) => {
      expect(path).toBe("/config/qBittorrent/qBittorrent.conf");
      return readFile();
    },
    putArchive: async (_id: string, path: string, tar: Buffer) =>
      void written.push({ path, text: untarFirst(tar)?.toString() ?? "" }),
  });
  afterEach(() => void written.splice(0));

  it("the login goes into the file that is in the volume", async () => {
    await preseedQbit(
      ctxOf(
        "",
        dockerWith(async () => Buffer.from(NEWER)),
      ),
      "id",
    );
    expect(written).toHaveLength(1);
    expect(written[0]?.path).toBe("/config");
    expect(written[0]?.text).toContain("Session\\GlobalUPSpeedLimit=500");
    expect(written[0]?.text).toMatch(/\[WebUI\][^[]*Username=admin/);
    expect(written[0]?.text).not.toContain("old:hash");
    expect(written[0]?.text).not.toContain("DefaultSavePath");
  });

  it("an empty volume gets the paths, the port and the ratio, too", async () => {
    await preseedQbit(
      ctxOf(
        "",
        dockerWith(async () => null),
      ),
      "id",
    );
    for (const l of ["DefaultSavePath=/media/downloads", "TempPath=/media/downloads/incomplete", "GlobalMaxRatio=1"])
      expect(written[0]?.text).toContain(`Session\\${l}\n`);
    expect(written[0]?.text).toContain("Session\\Port=6881\n");
  });

  it("a file that cannot be read is not written over", async () => {
    const docker = dockerWith(async () => {
      throw new Error("archive get: 500");
    });
    await expect(preseedQbit(ctxOf("", docker), "id")).rejects.toThrow("archive get: 500");
    expect(written).toEqual([]);
  });
});

describe("the downloads folder of a qBittorrent that runs", () => {
  let server: Server | undefined;
  afterEach(() => void server?.close());
  /** A WebUI that takes any login and wants its cookie for the rest. */
  async function webui(prefs: Record<string, unknown>, status = 200) {
    const sets: unknown[] = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        if (req.url === "/api/v2/auth/login") {
          res.writeHead(204, { "Set-Cookie": "QBT_SID_8081=1; path=/" });
          return res.end();
        }
        if (req.headers.cookie !== "QBT_SID_8081=1") return res.writeHead(403).end();
        if (req.url === "/api/v2/app/preferences") return res.end(JSON.stringify(prefs));
        const want = JSON.parse(new URLSearchParams(body).get("json") ?? "{}");
        sets.push(want);
        if (status === 200) Object.assign(prefs, want);
        res.writeHead(status).end();
      });
    });
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sets };
  }

  it("is changed once, with the folder for unfinished downloads in it", async () => {
    const w = await webui({ save_path: "/media/downloads/", temp_path: "/media/downloads/incomplete" });
    const ctx = ctxOf(w.url, undefined, "/srv/media/incoming");
    expect(await qbittorrent(ctx)).toEqual({ status: "done", detail: "downloads folder /media/incoming" });
    expect(await qbittorrent(ctx)).toEqual({ status: "ok", detail: "login works" });
    expect(w.sets).toEqual([{ save_path: "/media/incoming", temp_path: "/media/incoming/incomplete" }]);
  });

  it("a folder for unfinished downloads of the user's own stays", async () => {
    const w = await webui({ save_path: "/media/downloads", temp_path: "/config/unfinished" });
    expect((await qbittorrent(ctxOf(w.url))).status).toBe("ok");
    expect((await qbittorrent(ctxOf(w.url, undefined, "/srv/media/incoming"))).status).toBe("done");
    expect(w.sets).toEqual([{ save_path: "/media/incoming" }]);
  });

  it("the step fails when qBittorrent does not take it", async () => {
    const w = await webui({ save_path: "/media/downloads" }, 500);
    const step = qbittorrent(ctxOf(w.url, undefined, "/srv/media/incoming"));
    await expect(step).rejects.toThrow("qBittorrent did not take the downloads folder /media/incoming (500)");
  });
});
