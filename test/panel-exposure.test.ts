// The panel over plain http on a host with a public address: when Loge says so, in the panel and in `loge doctor`.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Docker } from "../src/docker.ts";
import { diagnose, doctor } from "../src/doctor.ts";
import { isPublicIpv4, lookAtExposure, onPublicAddress, publishedOpenly } from "../src/panel/exposure.ts";
import { createApp } from "../src/panel/server.ts";
import { Store } from "../src/secrets.ts";

// 8.8.8.8 stands for any public address: the ranges for documentation are public ones to Loge as well
const PUBLIC = "8.8.8.8";
const tmp = () => mkdtempSync(join(tmpdir(), "loge-exposure-"));
const published = (...ips: string[]) => ({
  NetworkSettings: {
    Networks: { bridge: {} },
    Ports: { "8080/tcp": ips.map((HostIp) => ({ HostIp, HostPort: "80" })) },
  },
});
const dockerWith = (me: unknown) => ({ inspect: async () => me }) as unknown as Docker;

describe("a panel on a public address", () => {
  it("knows the addresses of the internet", () => {
    for (const ip of [PUBLIC, "::ffff:8.8.8.8", "203.0.113.5"]) expect(isPublicIpv4(ip), ip).toBe(true);
    for (const ip of [
      ...["192.168.1.10", "10.1.2.3", "172.18.0.1", "127.0.0.1", "169.254.1.1", "::ffff:192.168.1.10"],
      // carrier NAT and tailnets; IPv6, which every device at home has
      ...["100.101.102.103", "2001:db8::1", "fd7a:115c:a1e0::1", "0.0.0.0", "255.255.255.255", "nas", ""],
    ])
      expect(isPublicIpv4(ip), ip).toBe(false);
  });

  it("looks at where the port is published", () => {
    expect(publishedOpenly(published("0.0.0.0", "::"))).toBe(true);
    expect(publishedOpenly(published(PUBLIC))).toBe(true);
    expect(publishedOpenly(published("127.0.0.1"))).toBe(false);
    expect(publishedOpenly(published("100.101.102.103"))).toBe(false);
    expect(publishedOpenly({ NetworkSettings: { Networks: { bridge: {} }, Ports: {} } })).toBe(false);
    expect(publishedOpenly({ NetworkSettings: { Networks: { host: {} }, Ports: {} } })).toBe(true);
  });

  it("notes the answer, takes it back, and keeps it while nobody can tell", async () => {
    const store = new Store(tmp());
    const look = (ip: string | null, me: unknown) =>
      lookAtExposure(dockerWith(me), store, { lan: async () => ip, contained: () => true });
    expect(await look("192.168.1.10", published("0.0.0.0"))).toBe(true);
    expect(onPublicAddress(store)).toBe(false);
    expect(await look(PUBLIC, published("0.0.0.0"))).toBe(true);
    expect(onPublicAddress(store)).toBe(true);
    // no helper image, or Docker does not answer
    expect(await look(null, published("0.0.0.0"))).toBe(false);
    expect(await look(PUBLIC, undefined)).toBe(false);
    expect(onPublicAddress(store)).toBe(true);
    expect(await look(PUBLIC, published("127.0.0.1"))).toBe(true);
    expect(onPublicAddress(store)).toBe(false);
  });

  it("tells the page, before anybody signed in", async () => {
    const dir = tmp();
    const { app, store } = await createApp(dir, dockerWith(undefined));
    const internet = async (host: string, peer = "192.168.1.20") => {
      const env = { incoming: { socket: { remoteAddress: peer, remotePort: 1, remoteFamily: "IPv4" } } };
      const r = await app.request("/api/state", { headers: { Host: host } }, env);
      return ((await r.json()) as { internet: boolean }).internet;
    };
    expect(await internet("nas:8080")).toBe(false);
    expect(await internet("192.168.1.10:8080")).toBe(false);
    // opened by its public address, or by somebody on the internet (a port the router passes on)
    expect(await internet(`${PUBLIC}:8080`)).toBe(true);
    expect(await internet("box.example.org:8080", PUBLIC)).toBe(true);
    store.set("panel.onPublicAddress", true);
    expect(await internet("box.example.org:8080")).toBe(true);
  });

  it("is a remark in the doctor, not a failure, and names no address", async () => {
    const dir = tmp();
    const check = async () =>
      (await diagnose(dir, { docker: dockerWith(undefined) })).checks.find((c) => /http/.test(c.name));
    expect(await check()).toBeUndefined();
    new Store(dir).set("panel.onPublicAddress", true);
    expect(await check()).toMatchObject({ ok: true, unknown: true, fix: { kind: "page", to: "/access" } });
    const line = (await doctor(dir, { docker: dockerWith(undefined) })).find((c) => c.name === "Panel over http");
    expect(line?.detail).toContain("-p 127.0.0.1:8080:8080");
  });
});
