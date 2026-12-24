// Checks minisign signatures (https://jedisct1.github.io/minisign/): Ed25519 over the BLAKE2b-512 of a file, with Node's
// OpenSSL. A person signs a release's manifest with the minisign program (docs/release.md); Loge Desktop only checks.
// This folder's files import nothing but Node and each other: the update tool runs from a copy of them (tool.ts).
import { createHash, createPublicKey, type KeyObject, verify as verifyEd25519 } from "node:crypto";

export interface PublicKey {
  /** as minisign prints it, 16 hexadecimal digits */
  id: string;
  key: KeyObject;
}

export class SignatureError extends Error {}

const base64 = (text: string, length: number, what: string): Buffer => {
  const line = text.trim();
  const b = Buffer.from(line, "base64");
  // Buffer skips what is not base64; a key or signature with such characters is a damaged one
  if (b.length !== length || b.toString("base64") !== line) throw new SignatureError(`${what} is damaged`);
  return b;
};
const idOf = (b: Buffer) => Buffer.from(b.subarray(2, 10)).reverse().toString("hex").toUpperCase();

/** The key as minisign writes it: the line in minisign.pub that starts with "RW". */
export function publicKey(text: string): PublicKey {
  const b = base64(text, 42, "the public key");
  if (b.toString("latin1", 0, 2) !== "Ed") throw new SignatureError("the public key is not an Ed25519 key of minisign");
  const x = b.subarray(10).toString("base64url");
  return { id: idOf(b), key: createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" }) };
}

/**
 * Throws unless one of `keys` signed `data`. `signature` is the text of the .minisig file. Its trusted comment is signed,
 * too, and is returned.
 */
export function verifySignature(data: Buffer, signature: string, keys: readonly string[]): string {
  if (!keys.length) throw new SignatureError("no key to check a signature with");
  const [untrusted, line = "", comment = "", global = "", ...rest] = signature.replaceAll("\r\n", "\n").split("\n");
  if (!untrusted?.startsWith("untrusted comment: ") || !comment.startsWith("trusted comment: ") || rest.some(Boolean))
    throw new SignatureError("not a minisign signature");
  const sig = base64(line, 74, "the signature");
  // "Ed" signs the file itself instead of its hash: an old kind that minisign no longer makes
  if (sig.toString("latin1", 0, 2) !== "ED") throw new SignatureError("the signature is of an unknown kind");
  const id = idOf(sig);
  const key = keys.map(publicKey).find((k) => k.id === id);
  if (!key) throw new SignatureError(`signed with the key ${id}, which this Loge does not know`);
  const hash = createHash("blake2b512").update(data).digest();
  if (!verifyEd25519(null, hash, key.key, sig.subarray(10))) throw new SignatureError("the signature does not fit");
  const text = comment.slice("trusted comment: ".length);
  const signedToo = Buffer.concat([sig.subarray(10), Buffer.from(text)]);
  if (!verifyEd25519(null, signedToo, key.key, base64(global, 64, "the signature of the comment")))
    throw new SignatureError("the signature's comment was changed");
  return text;
}
