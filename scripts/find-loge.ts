// Looks for Loge the way its apps do (docs/player.md §2.4.2), and prints what answers: node scripts/find-loge.ts [seconds]
// Exit code 1 when nothing answers. For the smoke tests, and for a look into a real home network.
import { createSocket } from "node:dgram";
import { readName, TYPE, writeQuery } from "../src/announce/dns.ts";
import { SERVICE } from "../src/announce/service.ts";

export interface Found {
  name: string;
  host: string;
  address: string;
  port: number;
  txt: Record<string, string>;
  /** seconds the answer may be remembered; 0 is a goodbye */
  ttl: number;
}

/** The Loge in an mDNS answer, if there is one. */
export function readFound(b: Buffer): Found | undefined {
  const found: Partial<Found> = { txt: {} };
  let at = 12;
  for (let i = b.readUInt16BE(4); i > 0; i--) at = readName(b, at).next + 4;
  for (let i = b.readUInt16BE(6) + b.readUInt16BE(8) + b.readUInt16BE(10); i > 0; i--) {
    const { name, next } = readName(b, at);
    const type = b.readUInt16BE(next);
    const from = next + 10;
    const end = from + b.readUInt16BE(next + 8);
    if (type === TYPE.PTR && name.join(".") === SERVICE.join(".")) {
      found.name = readName(b, from).name[0];
      found.ttl = b.readUInt32BE(next + 4);
    }
    if (type === TYPE.SRV) {
      found.port = b.readUInt16BE(from + 4);
      found.host = readName(b, from + 6).name.join(".");
    }
    if (type === TYPE.A) found.address = [...b.subarray(from, end)].join(".");
    if (type === TYPE.TXT)
      for (let t = from; t < end; t += (b[t] ?? 0) + 1) {
        const [k = "", v = ""] = b.toString("utf8", t + 1, t + 1 + (b[t] ?? 0)).split("=");
        (found.txt as Record<string, string>)[k] = v;
      }
    at = end;
  }
  return found.name && found.port && found.address ? (found as Found) : undefined;
}

/** Asks twice and collects the answers. */
export function find(seconds: number): Promise<Found[]> {
  return new Promise((ok, fail) => {
    const all = new Map<string, Found>();
    const socket = createSocket("udp4");
    socket.on("error", fail);
    socket.on("message", (m) => {
      const f = readFound(m);
      if (f) all.set(`${f.name} ${f.address}`, f);
    });
    const ask = () => socket.send(writeQuery([{ name: SERVICE, type: TYPE.PTR }]), 5353, "224.0.0.251");
    socket.bind(0, () => {
      ask();
      setTimeout(ask, 1_100);
      setTimeout(() => {
        socket.close();
        ok([...all.values()]);
      }, seconds * 1000);
    });
  });
}

if (import.meta.main) {
  const list = await find(Number(process.argv[2] ?? 3));
  console.log(JSON.stringify(list, null, 2));
  process.exit(list.length ? 0 : 1);
}
