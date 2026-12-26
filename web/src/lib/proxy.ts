// The configuration for the user's own reverse proxy, ready to copy (Access page, "I already have a reverse proxy").
// Tried with real nginx and Traefik containers in front of Jellyfin, the player and the panel: films with range requests,
// Jellyfin's WebSocket, and connections that are silent for minutes.

export interface ProxySite {
  key: string;
  title: string;
  /** the whole name, like watch.example.com */
  name: string;
  /** the host port, null when Loge does not know it */
  port: number | null;
}

export const PROXY_KINDS = [
  { id: "nginx", label: "nginx" },
  { id: "traefik", label: "Traefik" },
  { id: "caddy", label: "Caddy" },
] as const;
export type ProxyKind = (typeof PROXY_KINDS)[number]["id"];

/** The example that fits the proxy Loge found on this host (src/access.ts). */
export const kindOf = (found: string | undefined): ProxyKind =>
  found === "Traefik" ? "traefik" : found === "Caddy" ? "caddy" : "nginx";

const nginx = (
  sites: ProxySite[],
  at: (s: ProxySite) => string,
) => `# for WebSockets: once, outside of the server blocks
map $http_upgrade $loge_connection {
  default upgrade;
  ''      close;
}
${sites
  .map(
    (s) => `
# ${s.title}
server {
  listen 443 ssl;
  server_name ${s.name};
  # your own certificate
  ssl_certificate     /etc/nginx/certs/example.com.pem;
  ssl_certificate_key /etc/nginx/certs/example.com.key;

  client_max_body_size 0;

  location / {
    proxy_pass http://${at(s)};
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $loge_connection;
    # films go straight through, and a quiet connection stays open
    proxy_buffering off;
    proxy_read_timeout 1h;
    proxy_send_timeout 1h;
  }
}
`,
  )
  .join("")}`;

const traefik = (sites: ProxySite[], at: (s: ProxySite) => string) => `http:
  routers:
${sites
  .map(
    (s) => `    loge-${s.key}:
      rule: "Host(\`${s.name}\`)"
      entryPoints: [websecure] # your HTTPS entry point
      service: loge-${s.key}
      tls: {} # or: { certResolver: <yours> }
`,
  )
  .join("")}  services:
${sites
  .map(
    (s) => `    loge-${s.key}:
      loadBalancer:
        servers:
          - url: "http://${at(s)}"
`,
  )
  .join("")}`;

const caddy = (sites: ProxySite[], at: (s: ProxySite) => string) =>
  sites.map((s) => `${s.name} {\n  reverse_proxy ${at(s)}\n}\n`).join("");

/** `host`: this server's address as the proxy reaches it. */
export const proxyExample = (kind: ProxyKind, sites: ProxySite[], host: string): string =>
  ({ nginx, traefik, caddy })[kind](sites, (s) => `${host}:${s.port ?? "<port>"}`).trimEnd();
