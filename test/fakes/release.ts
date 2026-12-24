// Signed releases for the tests of Loge Desktop's updates: minisign's own formats with a throwaway key, and a small server
// in place of GitHub. Real releases are signed by a person with the minisign program (docs/release.md); nothing here is
// part of a build.
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { channelOf, type Target } from "../../src/desktop/update/release.ts";

export interface TestKey {
  /** the line of minisign.pub */
  pub: string;
  id: Buffer;
  secret: KeyObject;
}

export function testKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const id = randomBytes(8);
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  return { pub: Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64"), id, secret: privateKey };
}

/** What `minisign -S` writes. */
export function minisign(data: Buffer, k: TestKey, comment = "test"): string {
  const sig = sign(null, createHash("blake2b512").update(data).digest(), k.secret);
  const global = sign(null, Buffer.concat([sig, Buffer.from(comment)]), k.secret);
  return [
    "untrusted comment: signature from a test key",
    Buffer.concat([Buffer.from("ED"), k.id, sig]).toString("base64"),
    `trusted comment: ${comment}`,
    global.toString("base64"),
    "",
  ].join("\n");
}

export interface TestRelease {
  manifest: Buffer;
  signature?: string;
  pkg: Buffer;
  file: string;
}

/** A release with one package, as scripts/release/manifest.ts describes it. */
export function testRelease(
  base: string,
  version: string,
  k: TestKey,
  o: { target?: Target; pkg?: Buffer; more?: Record<string, unknown> } = {},
): TestRelease {
  const pkg = o.pkg ?? Buffer.from(`package of ${version}`);
  const target = o.target ?? "windows-x64";
  const file = `loge-${version}-${target}.pkg`;
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 1,
      name: "Loge",
      version,
      tag: `v${version}`,
      channel: channelOf(version),
      dryRun: false,
      created: "2026-01-02T03:04:05.000Z",
      changes: `- What is new in ${version}`,
      links: { release: `${base}/tag/v${version}` },
      packages: [
        {
          id: `desktop-${target}`,
          edition: "desktop",
          target,
          file,
          url: `${base}/download/v${version}/${file}`,
          size: pkg.length,
          sha256: createHash("sha256").update(pkg).digest("hex"),
        },
      ],
      ...o.more,
    }),
  );
  return { manifest, signature: minisign(manifest, k), pkg, file };
}

/** `releases` as GitHub serves them; the newest stable one is "latest". `on` may answer a request in its own way. */
export async function releaseServer() {
  const releases = new Map<string, TestRelease>();
  const asked: string[] = [];
  const hook: { on?: (req: IncomingMessage, res: ServerResponse) => boolean } = {};
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    asked.push(`${path}${req.headers.range ? ` ${req.headers.range}` : ""}`);
    if (hook.on?.(req, res)) return;
    const send = (b: Buffer | string | undefined) => {
      if (b === undefined) return void res.writeHead(404).end();
      const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1] ?? 0);
      const body = Buffer.from(b);
      if (from) res.writeHead(206, { "Content-Range": `bytes ${from}-${body.length - 1}/${body.length}` });
      res.end(body.subarray(from));
    };
    if (path === "/list")
      return send(JSON.stringify([...releases.keys()].map((v) => ({ tag_name: `v${v}`, draft: false }))));
    const [, latest, tag, file] = /^\/releases\/(?:(latest)\/download|download\/v([^/]+))\/(.+)$/.exec(path) ?? [];
    const version = latest ? [...releases.keys()].filter((v) => !v.includes("-")).at(-1) : tag;
    const r = releases.get(version ?? "");
    if (!r) return send(undefined);
    send({ "loge-release.json": r.manifest, "loge-release.json.minisig": r.signature, [r.file]: r.pkg }[file ?? ""]);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    releases,
    asked,
    hook,
    base: `${origin}/releases`,
    source: (keys: string[]) => ({ releases: `${origin}/releases`, list: `${origin}/list`, keys }),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
