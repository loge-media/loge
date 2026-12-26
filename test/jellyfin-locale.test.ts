// The language and country of Jellyfin's metadata follow loge.yaml, and a choice made in Jellyfin itself stays.
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import type { Ctx } from "../src/ctx.ts";
import { steps } from "../src/plugins/index.ts";
import { metadataLocale, wizard } from "../src/wire/jellyfin.ts";

afterEach(() => vi.unstubAllGlobals());

const split = (l: string) => {
  const [language = "", country = ""] = l.split("-");
  return { language, country };
};

/** A Jellyfin with this language and country; `wizardDone: false` is one that was never started. */
function world(start: string, wizardDone = true) {
  const { language, country } = split(start);
  const jf: Record<string, unknown> = {
    PreferredMetadataLanguage: language,
    MetadataCountryCode: country,
    ServerName: "Loge",
    LibraryScanFanoutConcurrency: 3,
  };
  const posts: Record<string, unknown>[] = [];
  let broken = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (path === "/System/Info/Public") return Response.json({ StartupWizardCompleted: wizardDone });
      if (body && path === "/Startup/Configuration") Object.assign(jf, body);
      if (path !== "/System/Configuration") return Response.json({});
      if (!body) return Response.json(jf);
      if (broken) return new Response("no", { status: 500 });
      posts.push(body);
      Object.assign(jf, body);
      return new Response(null, { status: 204 });
    }),
  );
  const state = new Map<string, unknown>();
  const ctx = (locale: string, native = false) =>
    ({
      url: () => "http://jellyfin:8096",
      config: { locale: split(locale), admin: { user: "admin" } },
      secrets: { has: () => true, get: () => "key", servicePassword: () => "fixture-password" },
      store: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => void state.set(k, v) },
      ...(native ? { native: {} } : {}),
    }) as unknown as Ctx;
  return {
    jf,
    posts,
    state,
    wizard: (locale: string) => wizard(ctx(locale)),
    run: (locale: string, native?: boolean) => metadataLocale(ctx(locale, native)),
    inJellyfin: (l: string) =>
      Object.assign(jf, { PreferredMetadataLanguage: split(l).language, MetadataCountryCode: split(l).country }),
    fail: (on: boolean) => {
      broken = on;
    },
  };
}

describe("the language of Jellyfin's metadata", () => {
  it("follows a change in Loge, and leaves every other setting alone", async () => {
    const w = world("en-US", false);
    await w.wizard("en-US");
    expect(await w.run("en-US")).toEqual({ status: "ok", detail: "metadata in en-US" });
    expect(w.posts).toEqual([]);
    const before = { ...w.jf };
    // a failure is made up for by the next Apply
    w.fail(true);
    await expect(w.run("de-CH")).rejects.toThrow();
    w.fail(false);
    expect(await w.run("de-CH")).toMatchObject({ status: "done", detail: expect.stringContaining("de-CH") });
    expect(w.posts).toEqual([{ ...before, PreferredMetadataLanguage: "de", MetadataCountryCode: "CH" }]);
    expect((await w.run("de-CH")).status).toBe("ok");
    // the country alone, and once more
    expect((await w.run("de-AT")).status).toBe("done");
    expect(w.jf).toMatchObject({ PreferredMetadataLanguage: "de", MetadataCountryCode: "AT" });
    expect(w.posts).toHaveLength(2);
  });

  it("stays as somebody set it in Jellyfin, also when Loge's changes later", async () => {
    const w = world("en-US", false);
    await w.wizard("en-US");
    w.inJellyfin("fr-FR");
    for (const loge of ["en-US", "de-CH", "de-AT"])
      expect(await w.run(loge)).toMatchObject({ status: "ok", detail: expect.stringMatching(/^kept.*\(fr-FR\)/) });
    expect(w.posts).toEqual([]);
    // both the same again: from here on it follows
    await w.run("fr-FR");
    expect((await w.run("de-CH")).status).toBe("done");
  });

  it("is not touched on an install from before, until the language changes in Loge", async () => {
    const w = world("en-US");
    // nobody knows who set en-US; the second Apply does not know better
    for (let i = 0; i < 2; i++)
      expect(await w.run("de-CH")).toMatchObject({ status: "ok", detail: expect.stringMatching(/^kept.*\(en-US\)/) });
    expect(w.posts).toEqual([]);
    expect((await w.run("fr-FR")).status).toBe("done");
    expect(w.posts).toHaveLength(1);
  });

  it("in Loge Desktop goes on from what Loge set before", async () => {
    const w = world("en-US");
    expect((await w.run("de-CH", true)).status).toBe("done");
    w.inJellyfin("fr-FR");
    expect((await w.run("de-AT", true)).status).toBe("ok");
    expect(w.jf.PreferredMetadataLanguage).toBe("fr");
  });

  it("is the user's own in an adopted Jellyfin", () => {
    const ids = (more: object) =>
      steps(parseConfig({ version: 1, storage: { media: "/srv/media", downloads: "/srv/media/dl" }, ...more })).map(
        (s) => s.id,
      );
    expect(ids({})).toContain("metadataLocale");
    expect(ids({ adopt: { jellyfin: { container: "jf" } } })).not.toContain("metadataLocale");
  });
});
