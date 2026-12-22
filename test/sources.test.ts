import { describe, expect, it } from "vitest";
import { AUTO_ADDONS, addonFits, indexerFits, pickAddons, sourceLanguages } from "../src/sources.ts";

describe("which sources fit", () => {
  const langs = sourceLanguages({
    presets: { language: { require: [], prefer: ["original", "de"] } },
    locale: { language: "fr" },
  });
  const ok = {
    protocol: "torrent",
    privacy: "public",
    language: "en-US",
    categories: [2000, 5040],
    search: true,
    text: "a public tracker for MOVIES / TV",
  };

  it("takes English, the wanted audio and the UI language", () => {
    expect(langs).toEqual(["en", "de", "fr"]);
    expect(sourceLanguages({})).toEqual(["en"]);
  });

  it("lists public torrent indexers with films or series in those languages", () => {
    expect(indexerFits(ok, langs)).toBe(true);
    expect(indexerFits({ ...ok, language: "de-DE", categories: [5070] }, langs)).toBe(true);
    expect(indexerFits({ ...ok, language: "" }, langs)).toBe(true);
    expect(indexerFits({ ...ok, protocol: "usenet" }, langs)).toBe(false);
    expect(indexerFits({ ...ok, privacy: "private" }, langs)).toBe(false);
    expect(indexerFits({ ...ok, privacy: "semiPrivate" }, langs)).toBe(false);
    expect(indexerFits({ ...ok, categories: [3000, 7020] }, langs)).toBe(false);
    expect(indexerFits({ ...ok, language: "ru-RU" }, langs)).toBe(false);
    expect(indexerFits({ ...ok, search: false }, langs)).toBe(false);
    expect(indexerFits({ ...ok, text: "a public torrent site for ANIME" }, langs)).toBe(false);
    expect(indexerFits({ ...ok, text: "a public site for Hentai doujinshi" }, langs)).toBe(false);
    expect(indexerFits({ ...ok, text: "for movies, series, anime" }, langs)).toBe(true);
    expect(indexerFits({ ...ok, text: "a public torrent site for ANIME" }, langs, ["series", "anime"])).toBe(true);
    expect(indexerFits({ ...ok, text: "a public site for Hentai doujinshi" }, langs, ["anime"])).toBe(false);
    expect(indexerFits({ ...ok, categories: [5040] }, langs, ["movies"])).toBe(false);
    expect(indexerFits({ ...ok, categories: [2040] }, langs, ["movies"])).toBe(true);
  });

  it("lists add-ons that stream through the debrid account or as links, with nothing to set up", () => {
    const a = {
      types: ["p2p", "debrid"],
      services: ["realdebrid", "premiumize"],
      setup: false,
      text: "torrent streams",
    };
    expect(addonFits(a, "premiumize")).toBe(true);
    expect(addonFits(a)).toBe(false);
    expect(addonFits(a, "torbox")).toBe(false);
    expect(addonFits({ ...a, setup: true }, "premiumize")).toBe(false);
    expect(addonFits({ ...a, text: "an anime-only indexer" }, "premiumize")).toBe(false);
    expect(addonFits({ types: ["http"], services: [], setup: false, text: "links" })).toBe(true);
    // links, but only together with one of its services
    const both = { types: ["debrid", "http"], services: ["torbox", "realdebrid"], setup: false, text: "" };
    expect(addonFits(both)).toBe(false);
    expect(addonFits(both, "torbox")).toBe(true);
    expect(addonFits({ types: ["p2p"], services: [], setup: false, text: "" })).toBe(false);
    expect(addonFits({ types: ["live"], services: [], setup: false, text: "" })).toBe(false);
    expect(addonFits({ types: ["usenet"], services: ["premiumize"], setup: false, text: "" }, "premiumize")).toBe(
      false,
    );
  });

  it("picks at most AUTO_ADDONS, debrid ones first", () => {
    const mk = (i: number, types: string[]) => ({ id: String(i), types, services: [], setup: false, text: "" });
    const list = [mk(0, ["http"]), ...Array.from({ length: 12 }, (_, i) => mk(i + 1, ["debrid"]))];
    const p = pickAddons(list);
    expect(p).toHaveLength(AUTO_ADDONS);
    expect(p.every((a) => a.types.includes("debrid"))).toBe(true);
    expect(pickAddons([mk(0, ["http"]), mk(1, ["debrid"])]).map((a) => a.id)).toEqual(["1", "0"]);
  });
});
