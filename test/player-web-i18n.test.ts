import { describe, expect, it } from "vitest";
import { de } from "../player/src/i18n/de.ts";
import { en, type MessageKey } from "../player/src/i18n/en.ts";
import { fill, pickUiLanguage, translator } from "../player/src/i18n/translate.ts";
import { ERROR_CODES, RequestStateSchema } from "../src/player/contracts.ts";

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("catalogues", () => {
  it("have the same keys in English and German", () => {
    expect(Object.keys(de).sort()).toEqual(Object.keys(en).sort());
  });

  it("have no empty sentence and the same placeholders in both", () => {
    for (const key of Object.keys(en) as MessageKey[]) {
      expect(en[key].trim(), key).not.toBe("");
      expect(de[key].trim(), key).not.toBe("");
      expect(placeholders(de[key]), key).toEqual(placeholders(en[key]));
    }
  });

  it("have a sentence for every error code the server can send, and for the client's own", () => {
    for (const code of [...ERROR_CODES, "network", "bad-response"]) expect(en).toHaveProperty(`error.${code}`);
    for (const state of RequestStateSchema.options) expect(en).toHaveProperty(`requests.state.${state}`);
  });

  it("name no service the household might not have set up outside the About texts that are feature-gated, and what a debrid service itself causes", () => {
    const always = (Object.keys(en) as MessageKey[]).filter(
      (k) =>
        !k.startsWith("about.stream") &&
        k !== "version.fetching" &&
        ![
          "download.pendingHint",
          "download.waiting.service",
          "download.failed.given-up",
          "download.failed.version-gone",
        ].includes(k) &&
        !k.startsWith("about.requests") &&
        !k.startsWith("about.keep"),
    );
    for (const k of always) expect(en[k], k).not.toMatch(/debrid|seerr|radarr|sonarr|aiostreams|gelato/i);
  });
});

describe("translator", () => {
  it("fills placeholders and picks plural forms", () => {
    expect(fill("{a} and {b}", { a: 1 })).toBe("1 and {b}");
    const t = translator("en");
    expect(t.tn("library.count", 1)).toBe("1 title");
    expect(t.tn("library.count", 1200)).toBe("1,200 titles");
    expect(translator("de", "de-DE").tn("wait.minutes", 15)).toBe("15 Minuten");
  });
});

describe("UI language", () => {
  it("takes this device's choice, then the browser's, then the household's", () => {
    expect(pickUiLanguage("de", ["en-US"], "en")).toBe("de");
    expect(pickUiLanguage(null, ["fr-FR", "de-CH", "en"], "en")).toBe("de");
    expect(pickUiLanguage(null, ["fr-FR", "it"], "de")).toBe("de");
    expect(pickUiLanguage("xx", ["en-GB"], "de")).toBe("en");
  });
});
