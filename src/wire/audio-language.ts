// The language preset (loge.yaml `presets.language.prefer`) in Jellyfin's own apps. They start the audio track a file marks
// as its default, mostly English, unless the account names a language. Loge's player goes by the preset itself.
import { type Ctx, done, type Outcome, ok } from "../ctx.ts";
import { json } from "../http.ts";
import { accountsOf } from "./household.ts";
import { apiKey, jfHeaders, LOGE_USER_KEY, saveConfiguration } from "./jellyfin-users.ts";

/**
 * state.json: user id → what Loge last put there, "" being Jellyfin's default. Both the old and the new one while Loge
 * writes: an Apply that breaks off there finds one of them. Anything else was chosen in Jellyfin.
 */
const KEY = "jellyfin.audio";

interface User {
  Id: string;
  Name: string;
  Configuration?: Record<string, unknown> & {
    AudioLanguagePreference?: string | null;
    SubtitleLanguagePreference?: string | null;
    PlayDefaultAudioTrack?: boolean;
  };
}

/** The language Loge could have put there, "" for Jellyfin's defaults; null for any other combination. */
function current(u: User): string | null {
  const audio = u.Configuration?.AudioLanguagePreference || "";
  const subtitles = u.Configuration?.SubtitleLanguagePreference || "";
  const byDefault = u.Configuration?.PlayDefaultAudioTrack !== false;
  return audio === subtitles && byDefault === (audio === "") ? audio : null;
}

/** With "original" first nothing is to be set: a file's default track mostly is the original one. */
const wanted = (prefer: readonly string[]) => {
  const first = prefer.find((l) => l !== "unknown");
  return first === "original" ? undefined : first;
};

/**
 * Only accounts Loge made: its own user (in an adopted Jellyfin the one it added there) and the household's profiles.
 * Forced subtitles follow, as Jellyfin shows those of the preferred language only. `PlayDefaultAudioTrack` has to go off:
 * with it Jellyfin takes the track marked as default before it looks at languages (12.2, MediaStreamSelector.cs).
 */
export async function audioLanguage(ctx: Ctx): Promise<Outcome> {
  const J = ctx.url("jellyfin");
  const headers = jfHeaders(await apiKey(ctx));
  const accounts = accountsOf(ctx.store);
  const profiles = new Set((ctx.config.profiles ?? []).map((p) => accounts[p.id]?.userId).filter(Boolean));
  const admin = ctx.config.admin.user.toLowerCase();
  const isLoges = (u: User) =>
    profiles.has(u.Id) ||
    (ctx.config.adopt?.jellyfin ? ctx.store.get<string>(LOGE_USER_KEY) === u.Id : u.Name.toLowerCase() === admin);
  const users = (await json<User[]>(`${J}/Users`, { headers })).filter(isLoges);

  const language = wanted(ctx.config.presets.language.prefer);
  let code = "";
  if (language) {
    // Jellyfin's own code for it: 12.2 lists "deu", older ones "ger", and its settings page knows only the one it lists
    const cultures = await json<{ TwoLetterISOLanguageName?: string; ThreeLetterISOLanguageName?: string }[]>(
      `${J}/Localization/Cultures`,
      { headers },
    );
    code = cultures.find((x) => x.TwoLetterISOLanguageName === language)?.ThreeLetterISOLanguageName ?? "";
    if (!code) return ok(`Jellyfin does not know the language ${language}`);
  }

  const marks = ctx.store.get<Record<string, string[]>>(KEY) ?? {};
  const mark = (id: string, codes: string[]) => {
    marks[id] = codes;
    ctx.store.set(KEY, marks);
  };
  const changed: string[] = [];
  const kept: string[] = [];
  for (const u of users) {
    const now = current(u);
    const loges = marks[u.Id] ?? [""];
    if (now === code) continue;
    if (now === null || !loges.includes(now)) {
      kept.push(u.Name);
      continue;
    }
    mark(u.Id, [now, code]);
    await saveConfiguration(ctx, headers, u, {
      AudioLanguagePreference: code,
      SubtitleLanguagePreference: code,
      PlayDefaultAudioTrack: code === "",
    });
    mark(u.Id, [code]);
    changed.push(u.Name);
  }
  const what = language ? `${language} first` : "the file's default track";
  const rest = kept.length ? `; kept as set in Jellyfin: ${kept.join(", ")}` : "";
  return changed.length ? done(`${changed.join(", ")}: ${what}${rest}`) : ok(`${what}${rest}`);
}
