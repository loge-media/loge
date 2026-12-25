// For the smoke test (scripts/smoke.sh): an app that keeps the contract (docs/player.md §2.4.3) against a real server
// behind its real Caddy. `node scripts/smoke-app.ts <address at home>`; user and password in LOGE_USER, LOGE_PASSWORD.
// It signs in, reads the list, finds its server again, meets a stranger with the same id at home, and goes away from home
// when the list has a name in the tailnet: then it comes in the way Tailscale Serve does. Prints the list as JSON.
import { once } from "node:events";
import { createServer, request } from "node:http";
import { AppClient } from "../test/fakes/app-client.ts";

/** Caddy's listener for Serve (src/front.ts). */
const SERVE = 48090;
const VISITOR = { "X-Forwarded-For": "100.101.102.103", "Tailscale-User-Login": "dora@example.org" };

const home = process.argv[2] ?? "";
const check = (ok: boolean, what: string) => {
  if (!ok) throw new Error(what);
};

/** One request with a `Host` of our own, which fetch does not send. */
function send(to: string, host: string, path: string, init: RequestInit = {}, more = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const headers = { ...Object.fromEntries(new Headers(init.headers)), ...more, Host: host };
    const r = request(`${to}${path}`, { method: init.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0 })));
    });
    r.on("error", reject);
    r.end(init.body ?? undefined);
  });
}

let away = false;
const app = new AppClient((url, init) => {
  const u = new URL(url);
  if (u.protocol === "https:") return send(`http://127.0.0.1:${SERVE}`, u.host, u.pathname, init, VISITOR);
  return away ? Promise.reject(new TypeError("no route")) : fetch(url, init);
}, 5_000);

await app.signIn(home, process.env.LOGE_USER ?? "", process.env.LOGE_PASSWORD ?? "");
check(
  app.addresses.some((a) => a.kind === "home" && a.url === home),
  `the list does not have ${home}`,
);
const list = app.addresses;
check((await app.look()) === home, "the app does not find its server again");
check((await app.get("/api/auth/me")).status === 200, "the token does not work after the proof");

// another device at home with the public id, which passes the question on: once as itself, once as the real server
const heard: string[] = [];
let as = "";
const stranger = createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  heard.push(`${req.url} ${JSON.stringify(req.headers)} ${body}`);
  const answer = await send(home, as, req.url ?? "/", {
    method: req.method,
    headers: { "Content-Type": "application/json" },
    body: body || null,
  });
  res.writeHead(answer.status, { "Content-Type": "application/json" }).end(await answer.text());
}).listen(0, "0.0.0.0");
await once(stranger, "listening");
const port = (stranger.address() as { port: number }).port;
const own = `${new URL(home).hostname}:${port}`;
for (as of [own, new URL(home).host]) {
  app.addresses = [{ kind: "home", url: `http://${own}` }];
  check((await app.look()) === null, `a stranger that passes the question on as ${as} is taken for the server`);
}
check(heard.length === 4 && !/loge_app_|authorization/i.test(heard.join()), "the stranger heard more than it should");
stranger.close();
stranger.closeAllConnections();

app.addresses = list;
const tailnet = list.find((a) => a.kind === "tailnet");
if (tailnet) {
  away = true;
  check((await app.look()) === tailnet.url, "away from home the app does not take the name in the tailnet");
  check((await app.get("/api/auth/me")).status === 200, "the token does not work in the tailnet");
  // the question about home, asked over the way in from the tailnet
  const ask = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device: "x", challenge: "c".repeat(43) }),
  };
  const res = await send(`http://127.0.0.1:${SERVE}`, new URL(home).host, "/api/auth/proof", ask, VISITOR);
  check(res.status === 403, `the way in from the tailnet answers the question about home (${res.status})`);
}
console.log(JSON.stringify(list));
