// Host names in access.hosts (#37): one that cannot be used is refused when saved, and never stops an installation that
// already has it.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { caddyfile } from "../src/access.ts";
import { hostProblems, parseConfig, publicHost, usedHosts } from "../src/config.ts";
import { Desired } from "../src/panel/desired.ts";
import { pluginHosts, siteHosts } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";

const raw = (hosts: Record<string, string>, more: object = {}) => ({
  version: 1,
  storage: { media: "/m", downloads: "/m/dl" },
  mode: "download",
  plugins: ["core", "requests"],
  access: { mode: "domain", domain: "example.org", hosts },
  ...more,
});
const cfg = (hosts: Record<string, string>, more?: object) => parseConfig(raw(hosts, more));
const served = (c: ReturnType<typeof cfg>) => siteHosts(c).map((h) => h.host);

describe("host names in loge.yaml", () => {
  it("are fine as they come, also with several labels, and are stored in lower case", () => {
    expect(hostProblems(cfg({}))).toEqual([]);
    const c = cfg({ jellyfin: " Watch ", seerr: "ask.home" });
    expect(c.access.hosts.jellyfin).toBe("watch");
    expect(hostProblems(c)).toEqual([]);
    expect(served(c)).toEqual(["watch.example.org", "ask.home.example.org", "loge.example.org"]);
  });

  it("load when they cannot be used, are named, and stay out of the Caddyfile", () => {
    for (const bad of ["watch tv", "-watch", "", "watch{", "watch\n}", "*", "a".repeat(64)]) {
      const c = cfg({ jellyfin: bad });
      expect(hostProblems(c)).toEqual([
        expect.stringMatching(/^access\.hosts\.jellyfin: "[\s\S]*" is not a host name; use/),
      ]);
      expect(served(c)).toEqual(["requests.example.org", "loge.example.org"]);
      expect(publicHost(c, "jellyfin")).toBeUndefined();
    }
    const whole = cfg({ jellyfin: "watch.example.org" });
    expect(hostProblems(whole)[0]).toMatch(/already has the domain in it/);
  });

  it("are left out when two services share one, whichever was meant", () => {
    const c = cfg({ jellyfin: "watch", seerr: "Watch" });
    expect(hostProblems(c)).toEqual(['access.hosts: jellyfin and seerr both use "watch"; each needs its own name']);
    expect(served(c)).toEqual(["loge.example.org"]);
    expect(caddyfile(c, siteHosts(c)).text).not.toContain("watch.example.org");
    expect(hostProblems(cfg({ jellyfin: "x", seerr: "x", panel: "x" }))[0]).toContain(
      "jellyfin, seerr and panel all use",
    );
  });

  it("count only for services that are switched on, and only with an own domain", () => {
    expect(hostProblems(cfg({ audiobooks: "watch" }))).toEqual([]);
    expect(hostProblems(cfg({ audiobooks: "watch" }, { plugins: ["core", "audiobooks"] }))).toHaveLength(1);
    expect(
      hostProblems(cfg({ seerr: "watch" }, { adopt: { jellyfin: { container: "box" }, seerr: { container: "ask" } } })),
    ).toEqual([]);
    expect(hostProblems(cfg({}, { access: { mode: "lan", hosts: { seerr: "watch" } } }))).toEqual([]);
  });

  it("know the same services as the plugins", () => {
    for (const more of [
      { plugins: ["core"] },
      { plugins: ["core", "requests", "audiobooks", "player"] },
      { adopt: { jellyfin: { container: "box" }, seerr: { container: "ask" } } },
      { content: [], plugins: ["core", "audiobooks"] },
    ]) {
      const c = cfg({}, more);
      expect(new Set(usedHosts(c))).toEqual(new Set([...pluginHosts(c).map((h) => h.key), "panel"]));
    }
  });
});

describe("saving in the panel", () => {
  const open = (file?: object) => {
    const dir = mkdtempSync(join(tmpdir(), "loge-hosts-"));
    const store = new Store(dir);
    store.set("panel.draft", { version: 1 });
    const d = new Desired(dir, store);
    if (file) writeFileSync(d.path, stringify(file));
    return d;
  };
  const access = (hosts: Record<string, string>) => raw(hosts).access;

  it("refuses a name that cannot be used and two services with the same one", () => {
    const d = open(raw({}));
    expect(() => d.save({ access: access({ jellyfin: "watch tv" }) })).toThrow(/"watch tv" is not a host name/);
    expect(() => d.save({ access: access({ seerr: "watch" }) })).toThrow(/jellyfin and seerr both use "watch"/);
    expect(d.current()?.access.hosts.seerr).toBe("requests");
  });

  it("refuses to switch on a service whose name another one has", () => {
    const d = open(raw({ audiobooks: "watch" }));
    expect(() => d.save({ plugins: ["core", "audiobooks"] })).toThrow(/jellyfin and audiobooks both use "watch"/);
  });

  it("does not let an old problem block the other pages, only the Access page", () => {
    const d = open(raw({ jellyfin: "x", seerr: "x", panel: "x" }));
    expect(d.save({ timezone: "Europe/Zurich" }).valid).toBe(true);
    expect(d.save({ plugins: ["core"] }).valid).toBe(true); // two of the three are left
    expect(() => d.save({ access: access({ jellyfin: "x", panel: "x" }) })).toThrow(/both use "x"/);
    expect(d.save({ access: access({ jellyfin: "x" }) }).valid).toBe(true);
  });

  it("refuses them when the setup's draft becomes the first loge.yaml", () => {
    const d = open();
    expect(d.save({ access: access({ seerr: "watch" }), plugins: ["core", "requests"], mode: "download" }).valid).toBe(
      false,
    );
    expect(() => d.save({ storage: raw({}).storage })).toThrow(/both use "watch"/);
  });
});

describe("while the player does not answer", () => {
  const page = "handle_errors 502 503 504";
  const lan = [{ service: "player", port: 8090, target: "player:8090", gate: "player" as const }];

  it("its address shows a small page in place of an empty one, and leaves the player's own requests alone (2026-12-27)", () => {
    const { text } = caddyfile(cfg({}, { plugins: ["core", "player"] }), [], lan);
    expect(text.split(page)).toHaveLength(2);
    expect(text).toContain("<h1>Loge is starting</h1>");
    expect(text).toContain("<h1>Loge startet gerade</h1>");
    // only what asks for a page: the player tells by the bare status that the server is away
    for (const answer of text.split("\n").filter((l) => l.includes("<!doctype")))
      expect(answer).toMatch(/^\s*respond @(german|page) `.*` 503$/);
    expect(text.match(/header Accept \*text\/html\*/g)).toHaveLength(2);
    expect(text.match(/not path \/api\/\* \/jf\/\*/g)).toHaveLength(2);
  });

  it("no other service gets it, so an update without the player leaves Caddy as it is", () => {
    const c = cfg({ jellyfin: "watch" });
    expect(caddyfile(c, siteHosts(c)).text).not.toContain("handle_errors");
  });
});
