// `loge announce` (docs/player.md §2.4.2): says "here is Loge" in the home network, so that Loge's apps find the server
// without anybody typing an address. It runs in a container of its own on the host's network, the only one that does.
// It has no Docker socket, no data and no secrets, and opens no port but mDNS's own (5353/udp).
import { createSocket, type Socket } from "node:dgram";
import { writeFileSync } from "node:fs";
import { type Entry, readQuery, writeAnswer } from "./dns.ts";
import { answer, type Card, entries, goodbye, homeCards, type Identity, inNetwork } from "./service.ts";
import type { AnnounceState } from "./state.ts";

const GROUP = "224.0.0.251";
const PORT = 5353;
/** Cards come and go: Wi-Fi, a cable, a new address from the router. */
const LOOK_MS = 30_000;
/** The same record goes out to everybody once a second at most (RFC 6762 §6). */
const QUIET_MS = 1_000;

/** One network card: its own socket, so an answer leaves where the question came from. */
class Line {
  readonly card: Card;
  private readonly me: Identity;
  private socket?: Socket;
  /** it has the port: only then is there something to take back */
  private up = false;
  private timers = new Set<NodeJS.Timeout>();
  /** when a record last went out to everybody */
  private readonly said = new Map<string, number>();
  constructor(card: Card, me: Identity) {
    this.card = card;
    this.me = me;
  }

  open(lost: (e: Error) => void): Promise<void> {
    return new Promise((ok, fail) => {
      const socket = createSocket({ type: "udp4", reuseAddr: true });
      this.socket = socket;
      socket.once("error", fail);
      // Bound to the group and not to the host: what is sent to the host itself still goes to its own mDNS service
      // (Avahi, systemd-resolved), which shares the port.
      socket.bind({ port: PORT, address: GROUP, exclusive: true }, () => {
        try {
          socket.addMembership(GROUP, this.card.address);
          socket.setMulticastInterface(this.card.address);
          socket.setMulticastTTL(255);
        } catch (e) {
          fail(e as Error);
          return;
        }
        socket.off("error", fail);
        socket.on("error", lost);
        this.up = true;
        socket.on("message", (message, from) => this.heard(message, from.address, from.port));
        for (const ms of [0, 1_000]) this.later(ms, () => this.say());
        ok();
      });
    });
  }

  private later(ms: number, run: () => void) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      run();
    }, ms);
    this.timers.add(t);
  }

  private send(message: Buffer, port = PORT, to = GROUP) {
    // a card that is just going away: the next look closes this line
    this.socket?.send(message, port, to, () => undefined);
  }

  private say() {
    this.send(writeAnswer(entries(this.me, this.card.address)));
  }

  private heard(message: Buffer, from: string, port: number) {
    // every socket hears what arrives on any card
    if (!inNetwork(from, this.card)) return;
    const query = readQuery(message);
    const found = query && answer(query, entries(this.me, this.card.address));
    if (!query || !found) return;
    if (port !== PORT) return this.send(writeAnswer(found.answers, found.more, query), port, from);
    // Other servers may answer the same question: not all at once.
    this.later(20 + Math.random() * 100, () => {
      const now = Date.now();
      const key = (e: Entry) => `${e.type} ${e.name.join(".")}`;
      const answers = found.answers.filter((e) => now - (this.said.get(key(e)) ?? 0) >= QUIET_MS);
      if (!answers.length) return;
      for (const e of answers) this.said.set(key(e), now);
      this.send(writeAnswer(answers, found.more));
    });
  }

  /** Signs off: whoever has the server in a list takes it out. */
  close(): Promise<void> {
    for (const t of this.timers) clearTimeout(t);
    const socket = this.socket;
    this.socket = undefined;
    if (!socket) return Promise.resolve();
    return new Promise((ok) => {
      const done = () => {
        try {
          socket.close();
        } catch {} // closed already
        ok();
      };
      if (!this.up) return done();
      try {
        socket.send(writeAnswer(goodbye(this.me, this.card.address)), PORT, GROUP, done);
      } catch {
        done();
      }
    });
  }
}

export interface Announcer {
  stop(): Promise<void>;
}

/** Announces until it is stopped. Nothing that goes wrong ends it: it writes down why and tries again. */
export function announce(me: Identity, tell: (s: AnnounceState) => void): Announcer {
  const lines = new Map<string, Line>();
  let stopped = false;
  let busy = false;
  const look = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const cards = homeCards();
      const key = (c: Card) => `${c.name} ${c.address}/${c.netmask}`;
      for (const [k, line] of lines) {
        if (cards.some((c) => key(c) === k)) continue;
        lines.delete(k);
        await line.close();
      }
      let problem: Error | undefined;
      for (const card of cards) {
        if (lines.has(key(card)) || stopped) continue;
        const line = new Line(card, me);
        try {
          await line.open(() => {
            lines.delete(key(card));
            void line.close();
          });
          lines.set(key(card), line);
        } catch (e) {
          problem = e as Error;
          await line.close();
        }
      }
      const taken = (problem as NodeJS.ErrnoException | undefined)?.code === "EADDRINUSE";
      tell({
        state: lines.size ? "on" : problem ? (taken ? "taken" : "failed") : "no-network",
        addresses: [...lines.values()].map((l) => l.card.address),
        ...(problem ? { error: problem.message } : {}),
      });
    } finally {
      busy = false;
    }
  };
  void look();
  const timer = setInterval(() => void look(), LOOK_MS);
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await Promise.all([...lines.values()].map((l) => l.close()));
      lines.clear();
    },
  };
}

/** The identity from the container's environment. */
export function identityFrom(env: NodeJS.ProcessEnv): Identity {
  const id = env.LOGE_ANNOUNCE_ID ?? "";
  const port = Number(env.LOGE_ANNOUNCE_PORT);
  const api = Number(env.LOGE_ANNOUNCE_API);
  if (!/^[0-9a-f]{8,64}$/.test(id) || !Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(api))
    throw new Error("loge announce: LOGE_ANNOUNCE_ID, LOGE_ANNOUNCE_PORT and LOGE_ANNOUNCE_API are needed");
  return { id, port, api };
}

/** The container's program. `file`: where the panel reads how it goes. */
export function runAnnouncer(env: NodeJS.ProcessEnv, file: string): Announcer {
  let last = "";
  return announce(identityFrom(env), (s) => {
    const text = JSON.stringify(s);
    if (text === last) return;
    last = text;
    writeFileSync(file, text);
    console.log(
      s.state === "on"
        ? `Loge can be found on ${s.addresses.join(", ")}`
        : `Loge cannot be found: ${s.state}${s.error ? ` (${s.error})` : ""}. Trying again.`,
    );
  });
}
