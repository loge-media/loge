// The little of DNS that "here is Loge" needs (RFC 1035, 6762, 6763): reading a question, writing the answer. Pure.

export const TYPE = { A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33, NSEC: 47, ANY: 255 } as const;
/** The record replaces what others know under this name (mDNS "cache flush"). */
const FLUSH = 0x8000;

/** A name as its labels. A label may hold a space or a dot: "Loge 9f2c" is one. */
export type Name = readonly string[];

export interface Question {
  name: Name;
  type: number;
}

export interface Query {
  id: number;
  questions: Question[];
  /** PTR answers the asker knows already, with the seconds they are still good for */
  known: { name: Name; target: Name; ttl: number }[];
}

export interface Entry {
  name: Name;
  type: number;
  ttl: number;
  /** only this server has a record under this name */
  unique: boolean;
  data: Buffer;
}

/** Names are the same in upper and lower case. */
export const sameName = (a: Name, b: Name): boolean =>
  a.length === b.length && a.every((l, i) => l.toLowerCase() === b[i]?.toLowerCase());

export function encodeName(name: Name): Buffer {
  const parts = name.map((label) => {
    const text = Buffer.from(label, "utf8");
    if (!text.length || text.length > 63) throw new Error(`not a DNS label: ${label}`);
    return Buffer.concat([Buffer.from([text.length]), text]);
  });
  return Buffer.concat([...parts, Buffer.from([0])]);
}

export function readName(b: Buffer, start: number): { name: string[]; next: number } {
  const name: string[] = [];
  let at = start;
  let next = -1;
  let size = 0;
  for (;;) {
    const n = b.readUInt8(at);
    if (n >= 0xc0) {
      const to = b.readUInt16BE(at) & 0x3fff;
      if (next < 0) next = at + 2;
      if (to >= at) throw new RangeError("a pointer forward"); // only backwards, so it always ends
      at = to;
      continue;
    }
    if (n > 63) throw new RangeError("not a label");
    if (n === 0) return { name, next: next < 0 ? at + 1 : next };
    size += n + 1;
    if (size > 255 || at + 1 + n > b.length) throw new RangeError("a name too long");
    name.push(b.toString("utf8", at + 1, at + 1 + n));
    at += n + 1;
  }
}

/** A question from the network; undefined for an answer and for anything that is not DNS. */
export function readQuery(b: Buffer): Query | undefined {
  try {
    const flags = b.readUInt16BE(2);
    if (flags & 0xf800) return undefined; // an answer, or another kind of request
    const query: Query = { id: b.readUInt16BE(0), questions: [], known: [] };
    let at = 12;
    for (let i = b.readUInt16BE(4); i > 0; i--) {
      const { name, next } = readName(b, at);
      const cls = b.readUInt16BE(next + 2) & 0x7fff;
      if (cls === 1 || cls === 255) query.questions.push({ name, type: b.readUInt16BE(next) });
      at = next + 4;
    }
    for (let i = b.readUInt16BE(6); i > 0; i--) {
      const { name, next } = readName(b, at);
      const length = b.readUInt16BE(next + 8);
      if (b.readUInt16BE(next) === TYPE.PTR)
        query.known.push({ name, target: readName(b, next + 10).name, ttl: b.readUInt32BE(next + 4) });
      at = next + 10 + length;
    }
    return query;
  } catch (e) {
    if (e instanceof RangeError) return undefined;
    throw e;
  }
}

function writeEntry(e: Entry, legacy: boolean): Buffer {
  const head = Buffer.alloc(10);
  head.writeUInt16BE(e.type, 0);
  head.writeUInt16BE(1 | (e.unique && !legacy ? FLUSH : 0), 2);
  head.writeUInt32BE(legacy ? Math.min(e.ttl, 10) : e.ttl, 4);
  head.writeUInt16BE(e.data.length, 8);
  return Buffer.concat([encodeName(e.name), head, e.data]);
}

/** `legacy`: the question of a program that only knows ordinary DNS. Its answer repeats the question and its number. */
export function writeAnswer(answers: Entry[], more: Entry[] = [], legacy?: Query): Buffer {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(legacy?.id ?? 0, 0);
  head.writeUInt16BE(0x8400, 2);
  head.writeUInt16BE(legacy?.questions.length ?? 0, 4);
  head.writeUInt16BE(answers.length, 6);
  head.writeUInt16BE(more.length, 10);
  const asked = (legacy?.questions ?? []).map(writeQuestion);
  return Buffer.concat([head, ...asked, ...[...answers, ...more].map((e) => writeEntry(e, !!legacy))]);
}

/** A question, as an app asks it. */
export function writeQuery(questions: Question[], known: Entry[] = [], id = 0): Buffer {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0);
  head.writeUInt16BE(questions.length, 4);
  head.writeUInt16BE(known.length, 6);
  return Buffer.concat([head, ...questions.map(writeQuestion), ...known.map((e) => writeEntry(e, false))]);
}

function writeQuestion(q: Question): Buffer {
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(q.type, 0);
  tail.writeUInt16BE(1, 2);
  return Buffer.concat([encodeName(q.name), tail]);
}

export const ptr = (target: Name): Buffer => encodeName(target);
export const ipv4 = (address: string): Buffer => Buffer.from(address.split(".").map(Number));
export const txt = (fields: Record<string, string>): Buffer =>
  Buffer.concat(
    Object.entries(fields).map(([k, v]) => {
      const text = Buffer.from(`${k}=${v}`, "utf8");
      return Buffer.concat([Buffer.from([text.length]), text]);
    }),
  );
export const srv = (port: number, host: Name): Buffer =>
  Buffer.concat([Buffer.from([0, 0, 0, 0, port >> 8, port & 0xff]), encodeName(host)]);
/** "This name has only an IPv4 address": without it an iPhone waits for the IPv6 one. */
export const onlyIpv4 = (name: Name): Buffer => Buffer.concat([encodeName(name), Buffer.from([0, 1, 0x40])]);
