// What Loge says in the home network (docs/player.md §2.4.2), and what it answers to a question. Pure.
import { networkInterfaces } from "node:os";
import {
  type Entry,
  ipv4,
  type Name,
  onlyIpv4,
  ptr,
  type Query,
  type Question,
  sameName,
  srv,
  TYPE,
  txt,
} from "./dns.ts";

/** Everything the program that announces gets to know about this installation. */
export interface Identity {
  /** `serverId` of GET /api/health: random, says nothing about the household */
  id: string;
  /** where the player answers on this host */
  port: number;
  /** `apiVersion` of GET /api/health */
  api: number;
}

export const SERVICE: Name = ["_loge", "_tcp", "local"];
const ALL_SERVICES: Name = ["_services", "_dns-sd", "_udp", "local"];
/** Seconds others may remember it. Short, so that a server that lost its power is not shown for an hour. */
const TTL = 120;

/** The records of one network card. Neither the computer's name nor anybody's is in them. */
export function entries(me: Identity, address: string, ttl = TTL): Entry[] {
  const short = me.id.slice(0, 4);
  const instance: Name = [`Loge ${short}`, ...SERVICE];
  const host: Name = [`loge-${short}`, "local"];
  const fields = { v: "1", id: me.id, api: String(me.api) };
  return [
    { name: SERVICE, type: TYPE.PTR, ttl, unique: false, data: ptr(instance) },
    { name: instance, type: TYPE.SRV, ttl, unique: true, data: srv(me.port, host) },
    { name: instance, type: TYPE.TXT, ttl, unique: true, data: txt(fields) },
    { name: host, type: TYPE.A, ttl, unique: true, data: ipv4(address) },
    { name: host, type: TYPE.NSEC, ttl, unique: true, data: onlyIpv4(host) },
    { name: ALL_SERVICES, type: TYPE.PTR, ttl, unique: false, data: ptr(SERVICE) },
  ];
}

const matches = (q: Question, e: Entry, all: readonly Entry[]): boolean => {
  if (!sameName(q.name, e.name)) return false;
  if (q.type === e.type || q.type === TYPE.ANY) return true;
  // a kind this name does not have: say so, where there is a record for that
  return e.type === TYPE.NSEC && !all.some((x) => x.type === q.type && sameName(x.name, q.name));
};

/** The same records with no time left. The list of kinds of service stays: another Loge may still be in this network. */
export const goodbye = (me: Identity, address: string): Entry[] =>
  entries(me, address, 0).filter((e) => !sameName(e.name, ALL_SERVICES));

/** The answer to a question, or undefined when it is not about Loge, or the asker knows it. */
export function answer(query: Query, all: readonly Entry[]): { answers: Entry[]; more: Entry[] } | undefined {
  const known = (e: Entry) =>
    e.type === TYPE.PTR &&
    query.known.some((k) => sameName(k.name, e.name) && ptr(k.target).equals(e.data) && k.ttl >= e.ttl / 2);
  const answers = all.filter((e) => query.questions.some((q) => matches(q, e, all)) && !known(e));
  if (!answers.length) return undefined;
  // Whoever asks for the service wants the rest next.
  const found = answers.some((e) => sameName(e.name, SERVICE) || e.type === TYPE.SRV);
  const more = found ? all.filter((e) => !answers.includes(e) && !sameName(e.name, ALL_SERVICES)) : [];
  return { answers, more };
}

/** Cards that lead to containers, virtual machines or a VPN, not to the devices at home. */
const NOT_HOME =
  /^(lo\d*|docker|br-[0-9a-f]{12}$|veth|cni|flannel|cali|podman|lxc|lxdbr|incusbr|virbr|vmnet|vboxnet|vnet|tailscale|ts\d|wg|tun|tap|utun|zt|ppp|ipsec|nordlynx|proton)/i;
/** Addresses for use at home. A rented server has a public one, and there is nobody to tell. */
const AT_HOME = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

export interface Card {
  name: string;
  address: string;
  netmask: string;
}

export function homeCards(all: ReturnType<typeof networkInterfaces> = networkInterfaces()): Card[] {
  return Object.entries(all).flatMap(([name, list]) =>
    NOT_HOME.test(name)
      ? []
      : (list ?? [])
          .filter((a) => a.family === "IPv4" && !a.internal && AT_HOME.test(a.address))
          .map((a) => ({ name, address: a.address, netmask: a.netmask })),
  );
}

const number = (ip: string): number => ip.split(".").reduce((n, x) => n * 256 + Number(x), 0);

/** Whether a sender is in the network of this card. */
export function inNetwork(ip: string, card: Card): boolean {
  const mask = number(card.netmask);
  return (number(ip) & mask) === (number(card.address) & mask);
}
