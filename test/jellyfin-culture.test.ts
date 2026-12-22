// Jellyfin's own language (server texts, the names of what it creates) follows the language picked in Loge.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../src/ctx.ts";
import { uiCulture, wizard } from "../src/wire/jellyfin.ts";

const OPTIONS = ["en-US", "en-GB", "de", "fr", "fr-CA", "pt-BR", "pt-PT", "zh-CN", "zh-TW", "nb"].map((Value) => ({
  Name: Value,
  Value,
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Jellyfin's language from Loge's locale", () => {
  it("takes the language and country when Jellyfin has that pair, else the language alone", () => {
    expect(uiCulture({ language: "de", country: "CH" }, OPTIONS)).toBe("de");
    expect(uiCulture({ language: "fr", country: "CA" }, OPTIONS)).toBe("fr-CA");
    expect(uiCulture({ language: "fr", country: "CH" }, OPTIONS)).toBe("fr");
    expect(uiCulture({ language: "en", country: "GB" }, OPTIONS)).toBe("en-GB");
    expect(uiCulture({ language: "en", country: "US" }, OPTIONS)).toBe("en-US");
  });

  it("takes a regional variant when Jellyfin has the language only with a country", () => {
    expect(uiCulture({ language: "pt", country: "CH" }, OPTIONS)).toBe("pt-BR");
    expect(uiCulture({ language: "en", country: "CH" }, OPTIONS)).toBe("en-US");
    expect(uiCulture({ language: "no", country: "NO" }, OPTIONS)).toBe("nb");
  });

  it("reads codes Jellyfin spells with an underscore, and hands them back as Jellyfin has them", () => {
    const list = [{ Value: "en-US" }, { Value: "ar_SA" }, { Value: "zh_Hant_TW" }];
    expect(uiCulture({ language: "ar", country: "SA" }, list)).toBe("ar_SA");
    expect(uiCulture({ language: "ar", country: "EG" }, list)).toBe("ar_SA");
    expect(uiCulture({ language: "zh", country: "CN" }, list)).toBe("zh_Hant_TW");
  });

  it("stays English for a language Jellyfin does not have, and guesses without Jellyfin's list", () => {
    expect(uiCulture({ language: "xx", country: "YY" }, OPTIONS)).toBe("en-US");
    expect(uiCulture({ language: "de", country: "CH" }, undefined)).toBe("de");
    expect(uiCulture({ language: "en", country: "GB" }, undefined)).toBe("en-US");
  });

  it("is what the first start hands to Jellyfin", async () => {
    const sent: Record<string, unknown> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        if (init?.body) sent[path] = JSON.parse(String(init.body));
        if (path === "/System/Info/Public") return Response.json({ StartupWizardCompleted: false });
        if (path === "/Localization/Options") return Response.json(OPTIONS);
        return Response.json({});
      }),
    );
    const ctx = {
      url: () => "http://jellyfin:8096",
      config: { locale: { language: "de", country: "CH" }, admin: { user: "admin" } },
      secrets: { servicePassword: () => "fixture-password" },
      store: { set: () => {} },
    } as unknown as Ctx;
    await wizard(ctx);
    expect(sent["/Startup/Configuration"]).toMatchObject({
      UICulture: "de",
      MetadataCountryCode: "CH",
      PreferredMetadataLanguage: "de",
    });
  });
});
