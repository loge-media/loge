import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import { type Ctx, Secrets, WARNING } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { Store } from "../src/secrets.ts";
import { type DiskSpace, downloadHealth, downloadHealthResult, type HealthItem } from "../src/wire/arrhealth.ts";

const TB = 1e12;
const GB = 1e9;
const roots = ["/media/Movies", "/media/TV"];
const disks = (free: number, total = 4 * TB): DiskSpace[] => [
  { path: "/", freeSpace: 50 * GB, totalSpace: 100 * GB },
  { path: "/config", freeSpace: 0.1 * GB, totalSpace: 20 * GB },
  { path: "/media", freeSpace: free, totalSpace: total },
];
const fine = [
  { app: "prowlarr" as const, items: [] },
  { app: "sonarr" as const, items: [{ source: "IndexerSearchCheck", type: "notice", message: "just so you know" }] },
];

describe("downloadHealthResult()", () => {
  it("is ok when the apps report nothing and the media disk has room", () => {
    expect(downloadHealthResult(fine, disks(2 * TB), roots)).toEqual({
      status: "ok",
      detail: "Prowlarr, Sonarr healthy",
    });
  });

  it("fails with the app's own sentence on an error item", () => {
    const r = downloadHealthResult(
      [
        ...fine,
        {
          app: "radarr",
          items: [
            { source: "DownloadClientCheck", type: "error", message: "Unable to communicate with rdt-client" },
            { source: "UpdateCheck", type: "warning", message: "New update is available" },
          ],
        },
      ],
      disks(2 * TB),
      roots,
    );
    expect(r).toEqual({ status: "failed", detail: "Radarr: Unable to communicate with rdt-client" });
  });

  it("warns when no source has RSS, in its own words and not as a failure, next to an error that stays one", () => {
    // the message is in the app's language: the check's name counts
    const rss = { source: "IndexerRssCheck", type: "error", message: "Keine Indexer mit RSS-Sync verfügbar" };
    const down = { source: "DownloadClientCheck", type: "error", message: "Unable to communicate with rdt-client" };
    const alone = downloadHealthResult([...fine, { app: "radarr", items: [rss] }], disks(2 * TB), roots);
    expect(alone.status).toBe("ok");
    expect(alone.detail).toMatch(
      /^warning: Radarr: no source reports new releases by itself \(RSS\), so films come only/,
    );
    expect(alone.detail).not.toContain("Keine Indexer");
    const series = downloadHealthResult([{ app: "sonarr", items: [rss] }], disks(2 * TB), roots);
    expect(series.detail).toContain("so new episodes come only when they are searched for");
    expect(downloadHealthResult([{ app: "sonarr", items: [rss, down] }], disks(2 * TB), roots)).toEqual({
      status: "failed",
      detail: "Sonarr: Unable to communicate with rdt-client",
    });
  });

  it("keeps it ok with a warning detail when there are only warnings", () => {
    const r = downloadHealthResult(
      [{ app: "sonarr", items: [{ type: "warning", message: "Indexers unavailable due to failures: x" }] }],
      disks(2 * TB),
      roots,
    );
    expect(r).toEqual({ status: "ok", detail: `${WARNING}Sonarr: Indexers unavailable due to failures: x` });
  });

  it("leaves out that an app has an update: Loge pins the versions", () => {
    // the message is in the app's language: the check's name counts
    const update = { source: "UpdateCheck", type: "warning", message: "Neues Update ist verfügbar" };
    const down = { source: "IndexerStatusCheck", type: "warning", message: "Indexers unavailable due to failures: x" };
    const health = (items: HealthItem[]) =>
      downloadHealthResult(
        [
          { app: "prowlarr", items: [update] },
          { app: "sonarr", items },
        ],
        disks(2 * TB),
        roots,
      );
    expect(health([update])).toEqual({ status: "ok", detail: "Prowlarr, Sonarr healthy" });
    // it hides no other warning
    expect(health([update, down])).toEqual({ status: "ok", detail: `${WARNING}Sonarr: ${down.message}` });
  });

  it("does not fail for missing indexers when no source is set up", () => {
    const none = (app: "radarr" | "sonarr") => ({
      app,
      items: [
        { source: "IndexerRssCheck", type: "error", message: "No indexers available with RSS sync enabled" },
        { source: "IndexerSearchCheck", type: "warning", message: "No indexers available with Automatic Search" },
      ],
    });
    const health = [
      { app: "prowlarr" as const, items: [{ source: "IndexerCheck", type: "error", message: "No indexers enabled" }] },
      none("radarr"),
      none("sonarr"),
    ];
    const same = (r: string) => r;
    expect(downloadHealthResult(health, disks(2 * TB), roots, same, true)).toEqual({
      status: "ok",
      detail: "Prowlarr, Radarr, Sonarr healthy; no source is set up, so nothing is downloaded",
    });
    // picked in Loge, but gone from the apps: still an error
    expect(downloadHealthResult(health, disks(2 * TB), roots).status).toBe("failed");
    // anything else still counts
    const broken = { source: "RootFolderCheck", type: "error", message: "Missing root folder" };
    health[1]?.items.push(broken);
    expect(downloadHealthResult(health, disks(2 * TB), roots, same, true)).toEqual({
      status: "failed",
      detail: "Radarr: Missing root folder",
    });
    // an indexer the user added in the app itself, which does not answer
    const down = { source: "IndexerSearchCheck", type: "warning", message: "All search-capable indexers are down" };
    expect(downloadHealthResult([{ app: "sonarr", items: [down] }], [], roots, same, true).detail).toContain(
      down.message,
    );
  });

  it("names at most three errors", () => {
    const items = [1, 2, 3, 4, 5].map((n) => ({ type: "error", message: `e${n}` }));
    expect(downloadHealthResult([{ app: "prowlarr", items }], [], roots).detail).toBe(
      "Prowlarr: e1; Prowlarr: e2; Prowlarr: e3; and 2 more",
    );
  });

  it("fails on a nearly full media disk, once, and ignores other disks", () => {
    // below 10 GiB although above 5 %
    expect(downloadHealthResult(fine, disks(7.2 * GB, 100 * GB), roots)).toEqual({
      status: "failed",
      detail: "Media folder /media/Movies: 7.2 GB free of 100.0 GB",
    });
    // below 5 %
    expect(downloadHealthResult(fine, disks(0.1 * TB), roots)).toMatchObject({
      status: "failed",
      detail: "Media folder /media/Movies: 100.0 GB free of 4.0 TB",
    });
    // below 15 %: a warning, named by the host folder
    const host = (r: string) => r.replace(/^\/media/, "/srv/media");
    expect(downloadHealthResult(fine, disks(0.4 * TB), roots, host)).toEqual({
      status: "ok",
      detail: `${WARNING}Media folder /srv/media/Movies: 400.0 GB free of 4.0 TB`,
    });
  });

  it("falls back to the root disk when the media folder is not a mount of its own", () => {
    const only = [
      { path: "/", freeSpace: 5 * GB, totalSpace: 500 * GB },
      { path: "/config", freeSpace: 400 * GB, totalSpace: 500 * GB },
    ];
    expect(downloadHealthResult(fine, only, ["/media/TV"]).status).toBe("failed");
  });
});

describe("download-health job", () => {
  it("reads health and disk space of all three apps with their API key", async () => {
    const seen: string[] = [];
    const server = createServer((req: IncomingMessage, res) => {
      const [, app, ...rest] = (req.url ?? "").split("/");
      seen.push(`${app} ${req.headers["x-api-key"]} /${rest.join("/")}`);
      const body = req.url?.endsWith("/diskspace") ? disks(2 * TB) : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const config = parseConfig({
        version: 1,
        storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
        mode: "download",
        content: ["movies", "series"],
        plugins: ["core", "downloads"],
        sources: { indexers: ["example-indexer"] },
      });
      const store = new Store(mkdtempSync(join(tmpdir(), "loge-arrhealth-")));
      const secrets = new Secrets(store, config);
      for (const k of ["prowlarr", "sonarr", "radarr"]) secrets.set(`${k}.apikey`, `${k}key`);
      const ctx: Ctx = {
        config,
        store,
        secrets,
        docker: {} as Docker,
        url: (svc) => `${base}/${svc}`,
        container: () => undefined,
        log: () => {},
      };
      expect(await downloadHealth(ctx)).toEqual({ status: "ok", detail: "Prowlarr, Radarr, Sonarr healthy" });
      expect(seen.sort()).toEqual([
        "prowlarr prowlarrkey /api/v1/health",
        "radarr radarrkey /api/v3/diskspace",
        "radarr radarrkey /api/v3/health",
        "sonarr sonarrkey /api/v3/diskspace",
        "sonarr sonarrkey /api/v3/health",
      ]);
    } finally {
      server.close();
    }
  });
});
