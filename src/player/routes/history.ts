// The watch history (docs/player.md §2.7i). Who may see whose is decided here: administrators the household's,
// everybody else their own.
import { Hono } from "hono";
import { asUser, jellyfinFail } from "../as-user.ts";
import { HISTORY_PAGE_SIZE, type History, type Ok } from "../contracts.ts";
import { fail } from "../http.ts";
import { toCard } from "../jellyfin-map.ts";
import type { AppEnv, Services } from "../services.ts";

const USER_ID = /^[0-9a-f]{32}$/;

export function historyRoutes(s: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get("/", async (c) => {
    const { userId, isAdmin } = c.get("session");
    const asked = c.req.query("user");
    if (asked !== undefined && !USER_ID.test(asked)) return fail(c, "bad-request", { detail: "user" });
    if (!isAdmin && asked !== undefined && asked !== userId) return fail(c, "forbidden", { detail: "household" });
    const whose = isAdmin ? (asked ?? null) : userId;
    const { views, next } = s.history.page(whose, c.req.query("before") ?? null, HISTORY_PAGE_SIZE);
    try {
      // Covers and links as whoever asks may see them; anything else keeps only its name. Jellyfin's `Ids` ignores which
      // libraries are shared with them, so each title is asked for by itself, too.
      const ids = [...new Set(views.map((v) => v.itemId))];
      const found = ids.length ? await asUser(s, c).list("/Items", { Ids: ids.join(",") }) : [];
      const ip = c.get("net").ip;
      const checked = found.map(async (d) => {
        const card = toCard(d);
        return (await s.access.allowed(c.get("session"), ip, card.id)) ? [card] : [];
      });
      const cards = new Map((await Promise.all(checked)).flat().map((card) => [card.id, card]));
      const body: History = {
        entries: views.map((v) => {
          const card = cards.get(v.itemId);
          return {
            id: v.id,
            person: v.person,
            at: v.start,
            timeKnown: v.exact,
            finished: v.finished,
            progress: v.progress,
            item: { ...v.title, id: card?.id ?? null, poster: card?.poster ?? null },
          };
        }),
        next,
        people: isAdmin ? s.history.people() : [],
      };
      return c.json(body);
    } catch (err) {
      return jellyfinFail(s, c, err, "history");
    }
  });

  routes.delete("/", (c) => {
    const { userId, name } = c.get("session");
    s.history.clear(userId);
    s.logger.info("history.cleared", { user: name });
    return c.json({ ok: true } satisfies Ok);
  });

  return routes;
}
