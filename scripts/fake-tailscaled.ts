// A stand-in for tailscaled's LocalAPI on a unix socket: status, serve-config (with Etag/If-Match) and cert, as far as
// Loge uses them. For the unit tests (import startFake) and the smoke test (run it: node fake-tailscaled.ts DIR).
// The real daemon is not available in CI, and the developer's host Tailscale must never be touched.
//
// DIR/tailscaled.sock  the socket
// DIR/status.json      optional: fields that replace the default status (e.g. {"CertDomains": []})
// DIR/serve.json       the Serve config; read at start, written after every accepted POST
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const FAKE_NAME = "loge-test.tail1234.ts.net";

/** Self-signed for FAKE_NAME, valid until 2036-11-11. */
export const FAKE_CERT = `-----BEGIN CERTIFICATE-----
MIIBnjCCAUOgAwIBAgIUfDfV41+ZYAW96hWIyJGfhiduHeYwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZbG9nZS10ZXN0LnRhaWwxMjM0LnRzLm5ldDAeFw0yNjExMTQx
NTM2NTFaFw0zNjExMTExNTM2NTFaMCQxIjAgBgNVBAMMGWxvZ2UtdGVzdC50YWls
MTIzNC50cy5uZXQwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQYJjvUju1x/aYk
HXtpsGWCKH93GNbnhIHmUAh1T0lhvzVI2tpjcipMHRhoovTGlgFIuxGDXLBm97nG
eR4DFjObo1MwUTAdBgNVHQ4EFgQUzacY4342skfWrZIn8ZN+ahqhR6swHwYDVR0j
BBgwFoAUzacY4342skfWrZIn8ZN+ahqhR6swDwYDVR0TAQH/BAUwAwEB/zAKBggq
hkjOPQQDAgNJADBGAiEA81oAj+PABoX29l7RC7mXAgbeGxP7UX4wq6R9AzWVvrAC
IQDsazTMdC0mmzlcLamv0IP6IUPsoCbtFnY71TJZCb/86A==
-----END CERTIFICATE-----
`;

const baseStatus = () => ({
  Version: "1.90.0-fake",
  BackendState: "Running",
  Self: { DNSName: `${FAKE_NAME}.`, HostName: "loge-test", TailscaleIPs: ["100.64.0.7", "fd7a:115c:a1e0::7"] },
  CertDomains: [FAKE_NAME],
  MagicDNSSuffix: "tail1234.ts.net",
  CurrentTailnet: { Name: "example.org", MagicDNSSuffix: "tail1234.ts.net", MagicDNSEnabled: true },
});

export interface Fake {
  server: Server;
  socket: string;
  /** POSTs to serve-config that were accepted */
  writes: number;
  close(): Promise<void>;
}

export function startFake(dir: string): Promise<Fake> {
  const socket = join(dir, "tailscaled.sock");
  const servePath = join(dir, "serve.json");
  rmSync(socket, { force: true });
  const fake = { writes: 0 } as Fake;
  const read = (p: string) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null);
  const etag = (cfg: unknown) => createHash("sha256").update(JSON.stringify(cfg)).digest("hex");
  const server = createServer((req, res) => {
    const send = (code: number, body: string, headers: Record<string, string> = {}) => {
      res.writeHead(code, { "Content-Type": "application/json", ...headers });
      res.end(body);
    };
    if (req.headers.host !== "local-tailscaled.sock") return send(403, "invalid localapi request (Host)\n");
    const url = new URL(req.url ?? "/", "http://x");
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const status = { ...baseStatus(), ...read(join(dir, "status.json")) };
      if (url.pathname === "/localapi/v0/status") return send(200, JSON.stringify(status));
      if (url.pathname === "/localapi/v0/serve-config") {
        const cur = read(servePath);
        if (req.method === "GET") return send(200, JSON.stringify(cur), { Etag: etag(cur) });
        if (req.method === "POST") {
          if (req.headers["if-match"] !== etag(cur)) return send(412, "etag mismatch\n");
          writeFileSync(servePath, Buffer.concat(chunks));
          fake.writes++;
          return send(200, "");
        }
      }
      if (url.pathname.startsWith("/localapi/v0/cert/")) {
        const name = decodeURIComponent(url.pathname.slice("/localapi/v0/cert/".length));
        if (!status.CertDomains?.includes(name))
          return send(500, "TLS certificates are not enabled for this tailnet\n");
        return send(200, FAKE_CERT, { "Content-Type": "text/plain" });
      }
      send(404, "not found\n");
    });
  });
  fake.server = server;
  fake.socket = socket;
  fake.close = () => new Promise((r) => server.close(() => r()));
  return new Promise((resolve) => server.listen(socket, () => resolve(fake)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] ?? "/ts";
  startFake(dir).then((f) => console.log(`fake tailscaled on ${f.socket}`));
}
