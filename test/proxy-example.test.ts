import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { kindOf, proxyExample } from "../web/src/lib/proxy.ts";

const sites = [
  { key: "jellyfin", title: "Jellyfin", name: "watch.example.com", port: 8096 },
  { key: "audiobooks", title: "Audiobookshelf", name: "books.example.com", port: 13378 },
  { key: "panel", title: "Loge panel", name: "loge.example.com", port: null },
];
const host = "192.168.1.20";

describe("the examples for the user's own proxy (#45)", () => {
  it("nginx: one server per site, with WebSockets, the visitor and no buffering", () => {
    const text = proxyExample("nginx", sites, host);
    expect(text.match(/^map /gm)).toHaveLength(1);
    const servers = text.split(/^server \{$/m).slice(1);
    expect(servers).toHaveLength(3);
    for (const [i, s] of servers.entries()) {
      expect(s).toContain(`server_name ${sites[i]?.name};`);
      expect(s).toContain(`proxy_pass http://${host}:${sites[i]?.port ?? "<port>"};`);
      for (const line of [
        "proxy_http_version 1.1;",
        "proxy_set_header Host $host;",
        "proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
        "proxy_set_header X-Forwarded-Proto $scheme;",
        "proxy_set_header Upgrade $http_upgrade;",
        "proxy_set_header Connection $loge_connection;",
        "proxy_buffering off;",
      ])
        expect(s).toContain(line);
    }
  });

  it("Traefik: YAML with one router and one service per site", () => {
    const { http } = parse(proxyExample("traefik", sites, host));
    expect(Object.keys(http.routers)).toEqual(["loge-jellyfin", "loge-audiobooks", "loge-panel"]);
    expect(Object.keys(http.services)).toEqual(Object.keys(http.routers));
    expect(http.routers["loge-jellyfin"]).toEqual({
      rule: "Host(`watch.example.com`)",
      entryPoints: ["websecure"],
      service: "loge-jellyfin",
      tls: {},
    });
    expect(http.services["loge-audiobooks"].loadBalancer.servers).toEqual([{ url: `http://${host}:13378` }]);
  });

  it("Caddy: as before", () => {
    expect(proxyExample("caddy", sites.slice(0, 1), host)).toBe(
      "watch.example.com {\n  reverse_proxy 192.168.1.20:8096\n}",
    );
  });

  it("starts with the proxy found on this host", () => {
    expect(["Traefik", "Caddy", "Nginx Proxy Manager", "SWAG", undefined].map(kindOf)).toEqual([
      "traefik",
      "caddy",
      "nginx",
      "nginx",
      "nginx",
    ]);
  });
});
