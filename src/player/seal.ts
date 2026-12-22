// Sealed cookie values: AES-256-GCM with a key from HKDF-SHA256 over the session secret, salt "loge-player". The
// purpose string is both the HKDF info and the GCM additional data, so a value sealed for one use can't be replayed
// as another. Format: `v1.` + base64url(iv ‖ ciphertext ‖ tag).
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SALT = "loge-player";

export interface Sealer {
  seal(payload: unknown): string;
  /** null for anything that wasn't sealed by this key and purpose: no detail, no exceptions */
  unseal(value: string): unknown;
}

export function createSealer(secret: string, purpose: string): Sealer {
  const key = Buffer.from(hkdfSync("sha256", secret, SALT, `${purpose} ${VERSION}`, 32));
  const aad = Buffer.from(purpose);

  return {
    seal(payload) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad);
      const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
      return `${VERSION}.${Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url")}`;
    },
    unseal(value) {
      if (!value.startsWith(`${VERSION}.`)) return null;
      const raw = Buffer.from(value.slice(VERSION.length + 1), "base64url");
      if (raw.length < IV_BYTES + TAG_BYTES + 2) return null;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
        decipher.setAAD(aad);
        decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
        const plain = Buffer.concat([
          decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)),
          decipher.final(),
        ]);
        return JSON.parse(plain.toString("utf8")) as unknown;
      } catch {
        return null;
      }
    },
  };
}
