// While somebody searches: titles that fit what is typed so far, and the searches they used before. The search itself
// is `GET /api/search` (media.ts).
import { type Context, Hono } from "hono";
import { asUser, jellyfinFail, kinds } from "../as-user.ts";
import { SearchedSchema, type SearchHistory, type TitleSuggestions } from "../contracts.ts";
import { fail, readJson } from "../http.ts";
import { bestTitles, LibraryTitles } from "../library-titles.ts";
import type { AppEnv, Services } from "../services.ts";
import type { SuggestionEngine } from "../suggestions.ts";

const MAX_LIBRARY = 5;
const MAX_CATALOG = 5;
/** How long the first letter waits for the library's names; after that the answer says `pending`. */
const PATIENCE_MS = 2_500;

export function searchRoutes(s: Services, engine: SuggestionEngine): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const library = new LibraryTitles(s.now);
  s.settings.onChange(() => library.clear());

  const titlesOf = (c: Context<AppEnv>) => {
    const types = kinds(c, ["Movie", "Series"]);
    return types ? library.of(asUser(s, c), types) : null;
  };
  /** Null when it takes too long. */
  const soon = async <T>(wanted: Promise<T>): Promise<T | null> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => {
      timer = setTimeout(() => r(null), PATIENCE_MS);
      timer.unref();
    });
    return Promise.race([wanted, late]).finally(() => clearTimeout(timer));
  };

  routes.get("/suggest", async (c) => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 80);
    const from = c.req.query("from") ?? "library";
    if (from !== "library" && from !== "catalog") return fail(c, "bad-request", { detail: "from" });
    const none: TitleSuggestions = { items: [], pending: false };
    const reading = q.length < 2 ? null : titlesOf(c);
    if (!reading) return c.json(none);
    try {
      if (from === "library") {
        const index = await soon(reading);
        return c.json(
          index ? { items: bestTitles(index, q, MAX_LIBRARY), pending: false } : { ...none, pending: true },
        );
      }
      // What the library has is in its own part already. Without an answer from it a title may be there twice.
      const index = await soon(reading.catch(() => null));
      const found = await engine.matching(c, q, MAX_CATALOG, index?.keys ?? new Set(), c.req.raw.signal);
      return c.json(found satisfies TitleSuggestions);
    } catch (err) {
      // They typed on: nobody reads this answer, and nothing is wrong.
      if (c.req.raw.signal.aborted) return c.json(none);
      return jellyfinFail(s, c, err, "suggest");
    }
  });

  const mine = (c: Context<AppEnv>): SearchHistory => s.searches.of(c.get("session").userId);

  routes.get("/history", (c) => {
    // The search page is open: the first letter then finds the library's names already there.
    titlesOf(c)?.catch(() => undefined);
    return c.json(mine(c));
  });

  routes.post("/history", async (c) => {
    const parsed = await readJson(c, SearchedSchema);
    if (!parsed.ok) return parsed.res;
    s.searches.add(c.get("session").userId, parsed.data.q);
    return c.json(mine(c));
  });

  routes.delete("/history/:id", (c) => {
    s.searches.remove(c.get("session").userId, c.req.param("id"));
    return c.json(mine(c));
  });

  routes.delete("/history", (c) => {
    s.searches.clear(c.get("session").userId);
    return c.json(mine(c));
  });

  return routes;
}
