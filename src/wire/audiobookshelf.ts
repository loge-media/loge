// Audiobookshelf: root user = Loge admin, one library for audiobooks and one for podcasts.
import { type Ctx, done, type Outcome, ok } from "../ctx.ts";
import { HttpError, json } from "../http.ts";

interface Library {
  id: string;
  name: string;
  mediaType: "book" | "podcast";
  folders: { fullPath: string }[];
  settings?: { autoScanCronExpression?: string | null };
}

export const LIBRARIES = [
  { name: "Audiobooks", mediaType: "book", icon: "audiobookshelf", provider: "google", path: "/media/Audiobooks" },
  { name: "Podcasts", mediaType: "podcast", icon: "podcast", provider: "itunes", path: "/media/Podcasts" },
] as const;

/**
 * A token of the root user, signed in with the services' login. An install from 0.2.1 or older has the old shared
 * password there: Loge gets in with it once and changes it. `moved` says that this happened.
 */
async function token(ctx: Ctx): Promise<{ token: string; moved: boolean }> {
  const A = ctx.url("audiobookshelf");
  const username = ctx.config.admin.user;
  const login = async (password: string): Promise<string | undefined> => {
    try {
      const r = await json<{ user: { accessToken?: string; token?: string } }>(`${A}/login`, {
        body: { username, password },
      });
      const t = r.user.accessToken ?? r.user.token;
      if (!t) throw new Error("Audiobookshelf login returned no token");
      return t;
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) return undefined;
      throw e;
    }
  };
  const pw = ctx.secrets.servicePassword();
  const t = await login(pw);
  if (t) return { token: t, moved: false };
  const legacy = ctx.secrets.legacyPassword();
  const old = legacy === undefined ? undefined : await login(legacy);
  if (!old)
    throw new Error(
      `Audiobookshelf does not accept the login for apps (${username}); was its root password changed there? Set it to the one the panel shows (Services)`,
    );
  await json(`${A}/api/me/password`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${old}` },
    body: { password: legacy, newPassword: pw },
  });
  const now = await login(pw);
  if (!now) throw new Error("Audiobookshelf does not accept the new password");
  return { token: now, moved: true };
}

export async function setup(ctx: Ctx): Promise<Outcome> {
  const A = ctx.url("audiobookshelf");
  const changes: string[] = [];
  const status = await json<{ isInit: boolean }>(`${A}/status`);
  if (!status.isInit) {
    await json(`${A}/init`, {
      body: { newRoot: { username: ctx.config.admin.user, password: ctx.secrets.servicePassword() } },
    });
    changes.push(`root ${ctx.config.admin.user}`);
  }
  const signedIn = await token(ctx);
  if (signedIn.moved) changes.push("new password (the login for apps)");
  const headers = { Authorization: `Bearer ${signedIn.token}` };
  const have = (await json<{ libraries: Library[] }>(`${A}/api/libraries`, { headers })).libraries;
  // No file watcher on SMB/NFS: scan every hour instead.
  const cron = ctx.config.storage.nas ? "0 * * * *" : null;
  for (const l of LIBRARIES) {
    const cur = have.find((x) => x.folders.some((f) => f.fullPath.replace(/\/$/, "") === l.path));
    if (!cur) {
      await json(`${A}/api/libraries`, {
        headers,
        body: {
          name: l.name,
          folders: [{ fullPath: l.path }],
          icon: l.icon,
          mediaType: l.mediaType,
          provider: l.provider,
          settings: { autoScanCronExpression: cron },
        },
      });
      changes.push(l.name);
    } else if ((cur.settings?.autoScanCronExpression ?? null) !== cron) {
      await json(`${A}/api/libraries/${cur.id}`, {
        method: "PATCH",
        headers,
        body: { settings: { ...cur.settings, autoScanCronExpression: cron } },
      });
      changes.push(`${l.name} scan ${cron ?? "on change"}`);
    }
  }
  return changes.length ? done(changes.join(", ")) : ok("root user, Audiobooks, Podcasts");
}
