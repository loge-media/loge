// The library's lists in the browser (docs/player.md §2.7g): what is kept, for whom and how long, and what is loaded ahead.
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { libraryQuery, librarySearch, staysFor, tooOld, uniqueItems } from "../player/src/features/library/queries.ts";
import { budgetFor } from "../player/src/features/library/thrift.ts";
import { firstScreen } from "../player/src/ui/poster-image.ts";
import type { LibraryPage, MediaCard } from "../src/player/contracts.ts";

const card = (id: string): MediaCard => ({
  id,
  kind: "Movie",
  name: `Invented ${id}`,
  year: 2001,
  seriesId: null,
  seriesName: null,
  season: null,
  episode: null,
  poster: null,
  backdrop: null,
  thumb: null,
  logo: null,
  progress: null,
  played: false,
  favorite: false,
  runtimeMin: null,
  rating: null,
  officialRating: null,
  genres: [],
  streamOnly: false,
  overview: null,
});
const page = (start: number, ...ids: string[]): LibraryPage => ({ items: ids.map(card), total: 200, start });

afterEach(() => vi.unstubAllGlobals());

describe("the library's lists", () => {
  it("keeps the order in the address, and only one that exists", () => {
    expect(librarySearch({ sort: "year" })).toEqual({ sort: "year" });
    expect(librarySearch({ sort: "added" })).toEqual({});
    expect(librarySearch({ sort: "colour" })).toEqual({});
    expect(librarySearch({})).toEqual({});
  });

  it("shows a title once when a new film moved the ones behind it to the next page", () => {
    expect(uniqueItems([page(0, "a", "b"), page(60, "b", "c")]).map((x) => x.id)).toEqual(["a", "b", "c"]);
  });

  it("keeps the last list on the screen for the same account and kind only", () => {
    const { queryKey } = libraryQuery("ada", "films", "added");
    expect(staysFor("ada", "films", queryKey)).toBe(true);
    expect(staysFor("ben", "films", queryKey)).toBe(false);
    expect(staysFor("ada", "series", queryKey)).toBe(false);
    expect(staysFor("ada", "films", undefined)).toBe(false);
  });

  it("does not trust a list of more than five minutes ago", () => {
    const now = 1_000_000_000;
    expect(tooOld(now - 4 * 60_000, now)).toBe(false);
    expect(tooOld(now - 6 * 60_000, now)).toBe(true);
  });

  it("never answers one account with what was loaded for another", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
      asked.push(`${path} ${(init as { priority?: string }).priority}`);
      return Response.json(page(0, `for-${asked.length}`));
    });
    const qc = new QueryClient();
    await qc.prefetchInfiniteQuery(libraryQuery("ada", "films", "added", { priority: "low" }));
    expect(qc.getQueryData(libraryQuery("ben", "films", "added").queryKey)).toBeUndefined();
    await qc.prefetchInfiniteQuery(libraryQuery("ben", "films", "added"));
    const ids = (user: string) =>
      qc.getQueryData(libraryQuery(user, "films", "added").queryKey)?.pages[0]?.items.map((x) => x.id);
    expect([ids("ada"), ids("ben")]).toEqual([["for-1"], ["for-2"]]);
    expect(asked).toEqual([
      "/api/library/films?sort=added&start=0 low",
      "/api/library/films?sort=added&start=0 undefined",
    ]);
    qc.clear();
  });
});

describe("loading ahead", () => {
  it("holds back where data is saved or the line is slow", () => {
    expect(budgetFor(undefined, null)).toBe("covers");
    expect(budgetFor({ effectiveType: "4g", type: "wifi" }, 40_000_000)).toBe("covers");
    expect(budgetFor({ saveData: true, effectiveType: "4g" }, 40_000_000)).toBe("nothing");
    expect(budgetFor({ effectiveType: "slow-2g" }, null)).toBe("nothing");
    expect(budgetFor({ effectiveType: "2g" }, null)).toBe("nothing");
    expect(budgetFor({ effectiveType: "3g" }, null)).toBe("lists");
    expect(budgetFor({ type: "cellular", effectiveType: "4g" }, null)).toBe("lists");
    expect(budgetFor(undefined, 2_000_000)).toBe("lists");
  });

  it("takes the covers of the first screen, and not many on a large one", () => {
    expect(firstScreen(390, 844)).toBe(9);
    expect(firstScreen(1280, 800)).toBe(14);
    expect(firstScreen(3840, 2160)).toBe(24);
    expect(firstScreen(320, 200)).toBeGreaterThan(0);
  });
});
