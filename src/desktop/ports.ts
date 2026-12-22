// The ports on 127.0.0.1. They stay the same from start to start (browsers and Jellyfin's web app remember the address);
// only when another program has taken one, Loge moves to the next free one and wires the services again.
import { connect, createServer } from "node:net";
import type { Store } from "../secrets.ts";

export const HOST = "127.0.0.1";
/** Below the range Linux hands out to outgoing connections (32768 and up), so nothing sits there by chance. */
const FIRST = { panel: 28080, jellyfin: 28096, aiostreams: 28300, player: 28090, playerInternal: 28091 } as const;
export type Ports = Record<keyof typeof FIRST, number>;
const KEY = "desktop.ports";
const TRIES = 100;

export async function free(port: number): Promise<boolean> {
  const bound = await new Promise<boolean>((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen({ port, host: HOST, exclusive: true }, () => s.close(() => resolve(true)));
  });
  if (!bound) return false;
  // macOS lets Loge have 127.0.0.1 next to a program that listens on all addresses, and would cut that one off from there
  return new Promise((resolve) => {
    const c = connect({ port, host: HOST, timeout: 1000 });
    const done = (isFree: boolean) => {
      c.destroy();
      resolve(isFree);
    };
    c.once("connect", () => done(false));
    c.once("timeout", () => done(false));
    c.once("error", () => done(true));
  });
}

export async function choosePorts(store: Store, isFree = free): Promise<Ports> {
  const saved = store.get<Partial<Ports>>(KEY) ?? {};
  const out = {} as Ports;
  const taken = new Set<number>();
  for (const k of Object.keys(FIRST) as (keyof Ports)[]) {
    const from = saved[k] ?? FIRST[k];
    let port = from;
    while (taken.has(port) || !(await isFree(port))) {
      port++;
      if (port >= from + TRIES) throw new Error(`no free port for ${k} between ${from} and ${port - 1}`);
    }
    out[k] = port;
    taken.add(port);
  }
  if (JSON.stringify(out) !== JSON.stringify(saved)) store.set(KEY, out);
  return out;
}
