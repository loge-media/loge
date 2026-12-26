import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Desired } from "../src/panel/desired.ts";
import { Store } from "../src/secrets.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "loge-config-"));
  const store = new Store(dir);
  store.set("panel.draft", { version: 1 });
  return { dir, store, desired: new Desired(dir, store) };
}

it("restores replaced, new and deleted secrets when writing the YAML fails", () => {
  const { dir, store, desired } = fixture();
  try {
    desired.save(
      { storage: { media: "/m", downloads: "/m/dl" } },
      { nasPassword: "previous", acmeRoot: "previous root" },
    );
    const before = desired.raw();
    // A directory blocks the atomic writer's temporary file even when CI runs as root.
    mkdirSync(`${desired.path}.tmp`);
    expect(() => desired.save({ mode: "download" }, { nasPassword: "next", acmeRoot: "", debridKey: "new" })).toThrow();
    expect(desired.raw()).toEqual(before);
    expect(store.secret("nas.pass")).toBe("previous");
    expect(store.secret("acme-root.pem")).toBe("previous root");
    expect(store.hasSecret("debrid.key")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps drafts free of secrets and rejects whitespace before trial or save", () => {
  const { dir, store, desired } = fixture();
  try {
    expect(desired.save({ content: ["movies"] }, { acmeRoot: "" }).valid).toBe(false);
    expect(() => desired.save({}, { nasPassword: "typed" })).toThrow();
    expect(() => desired.save({}, { nasPassword: "   " })).toThrow(/whitespace/);
    expect(() => desired.trial({}, { nasPassword: "   " })).toThrow(/whitespace/);
    expect(store.hasSecret("nas.pass")).toBe(false);
    expect(store.hasSecret("nas.pass.trial")).toBe(false);
    expect(desired.raw()).toEqual({ version: 1, content: ["movies"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("saves no unknown time zone, but an old one in loge.yaml does not block the other pages", () => {
  const { dir, desired } = fixture();
  try {
    expect(() => desired.save({ timezone: "Europe/Zurch" })).toThrow(/timezone: "Europe\/Zurch" is not a time zone/);
    expect(desired.raw()).toEqual({ version: 1 });

    writeFileSync(desired.path, "version: 1\nstorage: { media: /m, downloads: /m/dl }\ntimezone: Europe/Zurch\n");
    expect(desired.current()?.timezone).toBe("Europe/Zurch");
    expect(desired.save({ mode: "download" }).valid).toBe(true);
    expect(desired.current()).toMatchObject({ mode: "download", timezone: "Europe/Zurch" });
    expect(() => desired.save({ timezone: "Europe/Zurch" })).toThrow(/not a time zone/);
    expect(desired.save({ timezone: "Europe/Zurich" }).valid).toBe(true);
    expect(desired.current()?.timezone).toBe("Europe/Zurich");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("saves what the first request of someone new leads to, next to the player's other settings", () => {
  const { dir, desired } = fixture();
  try {
    desired.save({ storage: { media: "/m", downloads: "/m/dl" }, access: { mode: "proxy" } });
    const player = { newRequesters: "admin", trustedProxies: ["192.168.20.10"], cookies: "always" };
    expect(desired.save({ profiles: [{ id: "doradora", name: "Dora" }], player }).valid).toBe(true);
    expect(desired.current()?.player).toEqual(player);
    expect(() => desired.save({ player: { ...player, newRequesters: "everyone" } })).toThrow(/newRequesters/);
    expect(desired.current()?.player).toEqual(player);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("saves no proxy that would let strangers in, but an old one in loge.yaml does not block the page", () => {
  const { dir, desired } = fixture();
  const player = (...trustedProxies: string[]) => ({ player: { newRequesters: "auto", trustedProxies } });
  try {
    expect(() => desired.save(player("0.0.0.0/0"))).toThrow(/"0\.0\.0\.0\/0" is too wide/);
    expect(desired.raw()).toEqual({ version: 1 });

    writeFileSync(
      desired.path,
      'version: 1\nstorage: { media: /m, downloads: /m/dl }\nplayer: { trustedProxies: ["0.0.0.0/0"] }\n',
    );
    expect(desired.save({ mode: "download" }).valid).toBe(true);
    expect(desired.save(player("0.0.0.0/0", "192.168.20.10")).valid).toBe(true);
    expect(() => desired.save(player("0.0.0.0/0", "::/0"))).toThrow(/"::\/0" is too wide/);
    expect(desired.save(player("192.168.20.10")).valid).toBe(true);
    expect(() => desired.save(player("0.0.0.0/0"))).toThrow(/too wide/);
    expect(desired.current()?.player).toMatchObject({ newRequesters: "auto", trustedProxies: ["192.168.20.10"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
