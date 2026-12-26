// Someone from a title's cast and crew: their page, and what else there is with them.
import { Hono } from "hono";
import { jellyfinFail } from "../as-user.ts";
import { fail, UpstreamError, upstreamFail } from "../http.ts";
import { personDetail, personMore } from "../people.ts";
import type { AppEnv, Services } from "../services.ts";
import type { SuggestionEngine } from "../suggestions.ts";
import { ITEM_ID } from "./media.ts";

export function peopleRoutes(s: Services, engine: SuggestionEngine): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get("/:id", async (c) => {
    const id = c.req.param("id").toLowerCase();
    if (!ITEM_ID.test(id)) return fail(c, "not-found");
    try {
      const person = await personDetail(s, c, id);
      return person ? c.json(person) : fail(c, "not-found");
    } catch (err) {
      return jellyfinFail(s, c, err, "person");
    }
  });

  routes.get("/:id/more", async (c) => {
    const id = c.req.param("id").toLowerCase();
    if (!ITEM_ID.test(id)) return fail(c, "not-found");
    try {
      return c.json(await personMore(s, c, engine, id));
    } catch (err) {
      // A refusal by Seerr says nothing about the session.
      if (err instanceof UpstreamError && err.upstream === "seerr") {
        s.logger.warn("seerr.failed", { upstream: "seerr", reason: err.kind, detail: `person ${err.status ?? ""}` });
        return upstreamFail(c, err);
      }
      return jellyfinFail(s, c, err, "person titles");
    }
  });

  return routes;
}
