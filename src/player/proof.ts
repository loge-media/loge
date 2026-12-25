// How a server shows an app that it is the one the app signed in to, before the app sends its token there over plain
// http (docs/player.md §2.4.3). Everybody can read `serverId`, and in another network the address may be another device's.
// HMAC-SHA-256 over what the app has just made up, with a key that only the app and its server have: the SHA-256 of
// the token, which is what the player keeps of it (app-devices.ts). The answer is good for this one question, for this
// device and for the address the question came in at: a stranger who passes the question on to the real server under
// another address gets an answer that does not fit.
import { createHash, createHmac } from "node:crypto";

const LABEL = "loge-proof-v1";

export const proofKey = (token: string): Buffer => createHash("sha256").update(token).digest();

/** `origin`: the address asked, as `http://192.168.1.10:8090` (lower case, no path, no port for 80). */
export const proofOf = (key: Buffer, q: { origin: string; device: string; challenge: string }): string =>
  createHmac("sha256", key).update([LABEL, q.origin, q.device, q.challenge].join("\n")).digest("base64url");
