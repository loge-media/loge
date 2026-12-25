// A public name for this installation: random, and the same as long as the session secret is. An app recognises its server
// by it under another address, and asks for it before it sends its token there. It cannot be turned back into the secret.
import { createHmac } from "node:crypto";

export const serverId = (sessionSecret: string): string =>
  createHmac("sha256", sessionSecret).update("loge-server-id").digest("hex").slice(0, 32);
