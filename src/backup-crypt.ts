// A bundle of `loge export` behind a passphrase (src/backup.ts). Node's own crypto: the key comes from scrypt, the data is
// sealed with AES-256-GCM, which also notices every changed byte.
//
// Version 1: the line "LOGE-ENC1", then 16 bytes salt, 12 bytes nonce, 16 bytes tag and the encrypted bundle. The scrypt
// parameters belong to the version and are not in the file, so no file can ask for gigabytes of memory. Other parameters
// or another cipher are a new version.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFileSync } from "node:fs";

/** Something the user has to change (wrong file, existing config, newer bundle); the commands exit with code 2. */
export class BackupError extends Error {}

const MARK = "LOGE-ENC";
const HEAD = Buffer.from(`${MARK}1\n`);
const SALT = 16;
const NONCE = 12;
const TAG = 16;
export const MIN_PASSPHRASE = 12;
/** A passphrase is a line of text; anything much longer is the wrong file. */
const MAX_PASSPHRASE = 1024;

/** 64 MB and a good part of a second for every guess (one of OWASP's equivalent settings). */
const keyOf = (passphrase: string, salt: Buffer) =>
  scryptSync(passphrase, salt, 32, { N: 2 ** 16, r: 8, p: 2, maxmem: 128 * 1024 * 1024 });

export const isEncrypted = (data: Buffer) => data.subarray(0, MARK.length).toString("latin1") === MARK;

export function encrypt(data: Buffer, passphrase: string): Buffer {
  if (passphrase.length < MIN_PASSPHRASE)
    throw new BackupError(`the passphrase is too short: at least ${MIN_PASSPHRASE} characters`);
  const salt = randomBytes(SALT);
  const nonce = randomBytes(NONCE);
  const c = createCipheriv("aes-256-gcm", keyOf(passphrase, salt), nonce, { authTagLength: TAG }).setAAD(HEAD);
  const sealed = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([HEAD, salt, nonce, c.getAuthTag(), sealed]);
}

/** `name` is what messages call the file. */
export function decrypt(data: Buffer, passphrase: string, name: string): Buffer {
  if (!data.subarray(0, HEAD.length).equals(HEAD))
    throw new BackupError(`${name} is encrypted in a way this Loge does not know; use a newer Loge to import it`);
  const [saltAt, nonceAt, tagAt] = [HEAD.length, HEAD.length + SALT, HEAD.length + SALT + NONCE];
  const salt = data.subarray(saltAt, nonceAt);
  const nonce = data.subarray(nonceAt, tagAt);
  const tag = data.subarray(tagAt, tagAt + TAG);
  if (tag.length < TAG) throw new BackupError(`${name} is cut short`);
  const d = createDecipheriv("aes-256-gcm", keyOf(passphrase, salt), nonce, { authTagLength: TAG })
    .setAAD(HEAD)
    .setAuthTag(tag);
  try {
    return Buffer.concat([d.update(data.subarray(tagAt + TAG)), d.final()]);
  } catch {
    throw new BackupError(`wrong passphrase, or ${name} is damaged`);
  }
}

/** The passphrase in a file, without the blanks and the line end around it. No message quotes what is in there. */
export function readPassphrase(file: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
  } catch (e) {
    const why = (e as NodeJS.ErrnoException).syscall ? (e as NodeJS.ErrnoException).code : "it is not text";
    throw new BackupError(`cannot read the passphrase file ${file} (${why})`);
  }
  // the same letters typed on another system can be other bytes
  const passphrase = text.trim().normalize("NFC");
  if (!passphrase) throw new BackupError(`the passphrase file ${file} is empty`);
  if (passphrase.length > MAX_PASSPHRASE || /[\r\n]/.test(passphrase))
    throw new BackupError(
      `${file} is not a passphrase file: it must hold one line of at most ${MAX_PASSPHRASE} characters`,
    );
  return passphrase;
}
