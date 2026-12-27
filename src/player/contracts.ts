// The player's API: what its server answers and its SPA sends (docs/player.md §0.3, §2). Shared by both, so it imports
// nothing but zod. The server answers with codes and data; every sentence the user reads lives in the SPA's catalogue.
// Media addresses are relative to the player's origin (`/jf/…`) and never carry a Jellyfin token.
import { z } from "zod";

/** Bumped when a change would break an older SPA talking to a newer server (or the desktop to a home server). */
export const API_VERSION = 1;
/** The oldest `apiVersion` an app may have been built for and still work with this server (docs/player.md §2.4.1). */
export const MIN_CLIENT_API = 1;

/** Where the player answers on a server's own address. */
export const PLAYER_PORT = 8090;

/** Prefix on the player's origin for the few Jellyfin paths a browser loads (images, streams, playlists, subtitles). */
export const MEDIA_PREFIX = "/jf";

// ------------------------------------------------------------------ errors

export const ERROR_STATUS = {
  "bad-request": 400,
  "invalid-credentials": 401,
  unauthorized: 401,
  forbidden: 403,
  "not-found": 404,
  "payload-too-large": 413,
  "unsupported-media-type": 415,
  /** PlaybackInfo answered without a playable source (a dead stream version) */
  "version-unavailable": 422,
  /** a request for something Seerr already has, or that the user may not ask for */
  "request-refused": 422,
  "rate-limited": 429,
  /** as many downloads of this user are waiting as may (docs/player.md §2.4.6) */
  "queue-full": 429,
  internal: 500,
  "upstream-error": 502,
  /** an upstream is down, a feature is off, or the player has no settings yet */
  unavailable: 503,
  "upstream-timeout": 504,
  /** no room for a download: `limit` is the household's setting, `disk` the server's disk */
  "no-space": 507,
} as const satisfies Record<string, number>;
export type ErrorCode = keyof typeof ERROR_STATUS;
export const ERROR_CODES = Object.keys(ERROR_STATUS) as [ErrorCode, ...ErrorCode[]];
export const ErrorCodeSchema = z.enum(ERROR_CODES);

/** The one error body of every `/api` route. `detail` is for logs and developers, never shown as the message. */
export const ApiErrorSchema = z.object({
  error: ErrorCodeSchema,
  detail: z.string().optional(),
  /** seconds, with 429 and some 503 answers; mirrors `Retry-After` */
  retryAfter: z.number().int().positive().optional(),
  /** which upstream failed, for the stall hint and the About dialog */
  upstream: z.enum(["jellyfin", "seerr"]).optional(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const OkSchema = z.object({ ok: z.literal(true) });
export type Ok = z.infer<typeof OkSchema>;

// ------------------------------------------------------------------ settings (controller → player, /internal)

export const FEATURES = ["films", "series", "streaming", "requests", "keep"] as const;
export const FeatureSchema = z.enum(FEATURES);
export type Feature = z.infer<typeof FeatureSchema>;

/** A language in `presets.language.prefer`: a two-letter code or "original" (the title's own language). */
export const LanguagePrefSchema = z.string().regex(/^(original|[a-z]{2})$/);

export const UI_LANGUAGES = ["en", "de"] as const;
export const UiLanguageSchema = z.enum(UI_LANGUAGES);
export type UiLanguage = z.infer<typeof UiLanguageSchema>;

/** What happens when a household member without a Seerr user asks for a title (D11). */
export const NewRequestersSchema = z.enum(["import", "auto", "admin"]);
export type NewRequesters = z.infer<typeof NewRequestersSchema>;

/** Where the player opens with the household's profiles, without a login (loge.yaml `player.openProfiles`). */
export const OPEN_PROFILES = ["never", "home", "tailnet"] as const;
export const OpenProfilesSchema = z.enum(OPEN_PROFILES);
export type OpenProfiles = z.infer<typeof OpenProfilesSchema>;

export const MAX_ADDRESSES = 8;
/** Where the player answers, best first (docs/player.md §2.4.3). An app skips a kind it does not know. */
export const AddressSchema = z.object({ kind: z.enum(["home", "tailnet", "domain"]), url: z.url().max(300) });
export type Address = z.infer<typeof AddressSchema>;

/** `PUT /internal/config`: everything the player needs, sent by the controller's wiring step (or the desktop). */
export const PlayerSettingsSchema = z.object({
  version: z.literal(1),
  /** the Loge release, shown in About */
  release: z.string().min(1).max(64),
  session: z.object({ secret: z.string().min(32).max(256) }),
  jellyfin: z.object({ url: z.url() }),
  seerr: z.object({ url: z.url(), apiKey: z.string().min(1).max(256) }).nullable(),
  /** with streaming: AIOStreams' manifest, whose TMDB lists fill the suggestions. The address holds its password. */
  catalog: z.url().nullable().default(null),
  /** peers whose `X-Forwarded-For`/`-Proto` count: host names (resolved) or IP addresses; empty = nobody */
  trustedProxies: z.array(z.string().min(1).max(253)).max(16),
  /** `host[:port]` values the player answers for; empty = any. Loge Desktop sets its own at the start instead. */
  allowedHosts: z.array(z.string().min(1).max(260)).max(32),
  cookies: z.object({ secure: z.enum(["auto", "always"]) }),
  /**
   * Whether answers over HTTPS tell browsers to use nothing else on this host name (HSTS). Not behind the user's own proxy:
   * the rule counts for every port of the name and for a year, and the panel may be on it over plain http.
   */
  hsts: z.boolean().default(true),
  features: z.array(FeatureSchema),
  /** B2.4: tabs a plugin adds; ids of pages compiled into the SPA */
  nav: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), order: z.number().int() })).max(16),
  language: z.object({
    audio: z.array(LanguagePrefSchema).min(1).max(8),
    ui: UiLanguageSchema,
    country: z.string().regex(/^[A-Z]{2}$/),
  }),
  requests: z.object({ newRequesters: NewRequestersSchema }),
  /** the household's profiles (src/wire/household.ts), shown as tiles to browsers at home */
  profiles: z
    .array(
      z.object({
        userId: z.string().regex(/^[0-9a-f]{32}$/),
        name: z.string().min(1).max(64),
        lock: z.enum(["open", "pin", "password"]),
        /** may ask for titles / titles they mark are downloaded */
        requests: z.boolean(),
        keep: z.boolean(),
      }),
    )
    .max(20)
    .default([]),
  /** private addresses that are not at home all the same (access.remote: a tailnet subnet router) */
  awayAddresses: z.array(z.string().max(64)).max(64).default([]),
  /** where the tiles are shown and a profile without a PIN opens (household.ts) */
  openProfiles: OpenProfilesSchema.default("home"),
  /**
   * Docker can put its own address in place of the visitor's (some NAS systems, rootless Docker). True only
   * where nothing of Loge's is reachable from outside: such a visitor then counts as at home, anywhere else as unknown.
   */
  hiddenIsHome: z.boolean().default(false),
  /**
   * The panel, which checks the Loge login (panel.ts); null in Loge Desktop, where nobody types one. `epoch` goes up with
   * every new Loge password: sessions made with an older one end.
   */
  loge: z.object({ url: z.url(), epoch: z.number().int().nonnegative() }).nullable().default(null),
  /** the most that converted downloads may take on the server's disk; 0 = no downloads (docs/player.md §2.4.6) */
  downloads: z.object({ maxBytes: z.number().int().nonnegative() }).default({ maxBytes: 20_000_000_000 }),
  /** the ways to this server that Loge has set up (src/addresses.ts), for the apps that are signed in */
  addresses: z.array(AddressSchema).max(MAX_ADDRESSES).default([]),
  /** link for administrators in the user menu ("Loge settings"); null when there is none to give */
  panelUrl: z.url().nullable(),
});
export type PlayerSettings = z.infer<typeof PlayerSettingsSchema>;

/** `GET /internal/health`. */
export const InternalHealthSchema = z.object({
  ok: z.boolean(),
  configured: z.boolean(),
  /** visitors came with an address of Docker's own and none with one of the home network (household.ts) */
  hidden: z.boolean().default(false),
});

/** `GET /internal/config`: only a hash, so the wiring step can tell "nothing changed". */
export const SettingsHashSchema = z.object({ hash: z.string().nullable() });

/**
 * `GET /internal/clips?wait=<seconds>`: streams Jellyfin took for a clip and has to forget (src/player/clips.ts), as soon as
 * there are any. `POST /internal/clips` says how each went.
 */
export const ClipSchema = z.object({
  itemId: z.string().regex(/^[0-9a-f]{32}$/),
  /** the stream's own row in Jellyfin */
  rowId: z.string().regex(/^[0-9a-f]{32}$/),
});
export type Clip = z.infer<typeof ClipSchema>;
export const ClipsSchema = z.object({ clips: z.array(ClipSchema) });
export const ClipAnswerSchema = z.object({ rowId: ClipSchema.shape.rowId, ok: z.boolean() });

/** `POST /internal/handoff`: a Jellyfin session the panel made by Quick Connect (D4). Answer: a one-time code. */
export const HandoffRequestSchema = z.object({
  token: z.string().min(16).max(256),
  userId: z.string().regex(/^[0-9a-f]{32}$/),
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
  /** made for the Loge login: the panel's count of its passwords when it was checked (`loge.epoch`); else null */
  loge: z.number().int().nonnegative().nullable().default(null),
});
export const HandoffCodeSchema = z.object({ code: z.string().min(32).max(128) });

/** The Loge password's length (src/panel/auth.ts). Anything else is not one, and is not sent to the panel. */
export const LOGE_PASSWORD = { min: 10, max: 200 } as const;

/** `POST /api/player/sign-in` at the panel, from the player: is this the Loge login? */
export const PanelSignInSchema = z.object({
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(LOGE_PASSWORD.max),
});
/** A code for the session the panel has handed over, or null: not the Loge login. */
export const PanelSignInAnswerSchema = z.object({ code: HandoffCodeSchema.shape.code.nullable() });

// ------------------------------------------------------------------ public bits and health

/** `GET /api/config`, no session needed: what the shell needs before and after sign-in. No secrets. */
export const PublicConfigSchema = z.object({
  apiVersion: z.number().int(),
  /** false until the controller has sent settings: the SPA shows "Loge is still setting this up" */
  configured: z.boolean(),
  release: z.string().nullable(),
  features: z.array(FeatureSchema),
  nav: z.array(z.object({ id: z.string(), order: z.number().int() })),
  language: z.object({ audio: z.array(z.string()), ui: UiLanguageSchema, country: z.string() }),
  /** films can be loaded to watch without a connection; absent on an older server */
  downloads: z.boolean().optional(),
  /** `/api/people` is there; absent on an older server */
  people: z.boolean().optional(),
  /** titles can be marked as watched (`/api/items/<id>/played`); absent on an older server */
  watched: z.boolean().optional(),
  /** there is a watch history (`/api/history`); absent on an older server */
  history: z.boolean().optional(),
});
export type PublicConfig = z.infer<typeof PublicConfigSchema>;

export const HealthSchema = z.object({
  ok: z.boolean(),
  configured: z.boolean(),
  jellyfin: z.boolean(),
  /** null without requests */
  seerr: z.boolean().nullable(),
  release: z.string().nullable(),
  apiVersion: z.number().int(),
  /** absent on a server from before Loge's apps could sign in */
  minClientApi: z.number().int().optional(),
  /** the same installation under every address it has; says nothing about it. Null before there are settings. */
  serverId: z.string().nullable().optional(),
});
export type Health = z.infer<typeof HealthSchema>;

// ------------------------------------------------------------------ sign-in

/** `GET /api/profiles`, no session needed: the tiles; empty for a visitor from outside. */
export const ProfilesSchema = z.object({
  profiles: z.array(z.object({ name: z.string(), ask: z.boolean() })),
});
export type Profiles = z.infer<typeof ProfilesSchema>;

/**
 * What people call their phones, fit for a list: every kind of space is one plain space, and characters that nobody sees
 * go (control characters, marks that turn the text around). The two that join letters and emoji stay.
 */
const deviceName = (raw: string): string =>
  raw
    .replace(/(?![\s\u200c\u200d])\p{C}/gu, "")
    .replace(/\s+/g, " ")
    .trim();

/** Loge's own apps ask for a token instead of a cookie, and give the device a name (docs/player.md §2.4.1). */
const appFields = {
  client: z.literal("app").optional(),
  /** shown in the list of devices and in Jellyfin's */
  device: z
    .string()
    .max(1024)
    .transform(deviceName)
    .pipe(
      z
        .string()
        .max(64)
        .regex(/[^\s\u200c\u200d]/),
    )
    .optional(),
};

/** `POST /api/auth/login`: the Loge login, a profile or any Jellyfin account. Jellyfin allows empty passwords. */
export const LoginRequestSchema = z.object({
  ...appFields,
  username: z.string().trim().min(1).max(128),
  password: z.string().max(1024),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

/** `POST /api/auth/handoff`: the code from the URL fragment after "Open" in the panel. */
export const HandoffLoginSchema = z.object({ ...appFields, code: z.string().min(32).max(128) });

/** `GET /api/auth/me`, also the answer to a sign-in. Never carries a token. */
export const MeSchema = z.object({
  userId: z.string().min(1),
  name: z.string().min(1),
  /** a Jellyfin administrator: sees the "Loge settings" link (the panel still asks for its own login) */
  isAdmin: z.boolean(),
  panelUrl: z.string().nullable(),
  /** what this profile may add (true for accounts that are not a profile): asking for titles, and downloads by "Keep" */
  requests: z.boolean(),
  keep: z.boolean(),
  /** there are profiles to pick from on this device: signing out leads to them */
  profiles: z.boolean(),
});
export type Me = z.infer<typeof MeSchema>;

export const LogoutRequestSchema = z.object({});

/** An app that is signed in. */
export const DeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** ms; `lastUsedAt` is up to an hour behind */
  createdAt: z.number().int(),
  lastUsedAt: z.number().int(),
  /** the one that asks */
  current: z.boolean(),
});
export type Device = z.infer<typeof DeviceSchema>;

/** `GET /api/auth/devices`: the apps the signed-in person is signed in with, last used first. */
export const DevicesSchema = z.object({ devices: z.array(DeviceSchema) });
export type Devices = z.infer<typeof DevicesSchema>;

/** The answer to a sign-in with `client: "app"`. The only one that carries a token, and it is the player's own. */
export const AppSignInSchema = z.object({ token: z.string(), device: DeviceSchema, me: MeSchema });
export type AppSignIn = z.infer<typeof AppSignInSchema>;

/** `GET /api/addresses`: every way to this server, best first. Only for who is signed in. */
export const AddressesSchema = z.object({ serverId: z.string(), addresses: z.array(AddressSchema) });
export type Addresses = z.infer<typeof AddressesSchema>;

/** `POST /api/auth/proof`: an app asks who is there before it sends its token over plain http (proof.ts). */
export const ProofRequestSchema = z.object({
  /** `device.id` from the sign-in */
  device: z.string().min(1).max(64),
  /** 32 random bytes in base64url, new for every question */
  challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export const ProofSchema = z.object({ proof: z.string() });
export type Proof = z.infer<typeof ProofSchema>;

// ------------------------------------------------------------------ browse

export const ItemKindSchema = z.enum(["Movie", "Series", "Episode"]);
export type ItemKind = z.infer<typeof ItemKindSchema>;

/** Image addresses are relative (`/jf/Items/<id>/Images/<Type>?tag=…`); the SPA adds `maxWidth`/`quality`. */
export const MediaCardSchema = z.object({
  id: z.string(),
  kind: ItemKindSchema,
  name: z.string(),
  year: z.number().int().nullable(),
  seriesId: z.string().nullable(),
  seriesName: z.string().nullable(),
  /** episodes: season and episode number, the SPA writes "S1 · E2" in its own words */
  season: z.number().int().nullable(),
  episode: z.number().int().nullable(),
  poster: z.string().nullable(),
  backdrop: z.string().nullable(),
  thumb: z.string().nullable(),
  logo: z.string().nullable(),
  /** 0–1 resume position, null when not started */
  progress: z.number().min(0).max(1).nullable(),
  played: z.boolean(),
  favorite: z.boolean(),
  runtimeMin: z.number().int().nullable(),
  rating: z.number().nullable(),
  officialRating: z.string().nullable(),
  genres: z.array(z.string()),
  /** a catalogue item (Gelato) without a file on disk */
  streamOnly: z.boolean(),
  /** only filled where a row shows it (hero, episodes, detail) */
  overview: z.string().nullable(),
});
export type MediaCard = z.infer<typeof MediaCardSchema>;

export const HomeSchema = z.object({
  hero: MediaCardSchema.nullable(),
  resume: z.array(MediaCardSchema),
  /** started or watched lately but without a resume point */
  recent: z.array(MediaCardSchema),
  nextUp: z.array(MediaCardSchema),
  latestFilms: z.array(MediaCardSchema),
  latestSeries: z.array(MediaCardSchema),
});
export type Home = z.infer<typeof HomeSchema>;

/** A poster on the start page that is not (only) an item of the library. */
export const SuggestionSchema = z.object({
  kind: z.enum(["Movie", "Series"]),
  /** the library's item; null for a title of the catalogue, which `/api/suggestions/open` turns into one */
  id: z.string().nullable(),
  tmdbId: z.number().int().nullable(),
  name: z.string(),
  year: z.number().int().nullable(),
  poster: z.string().nullable(),
  /** can only be asked for here, not played */
  request: z.boolean(),
});
export type Suggestion = z.infer<typeof SuggestionSchema>;

/** `GET /api/suggestions`: what else the start page shows. Nothing in it is on `/api/home` too, or here twice. */
export const SuggestionsSchema = z.object({
  /** "Because you watched …" */
  because: z.array(z.object({ name: z.string(), items: z.array(SuggestionSchema) })),
  films: z.array(SuggestionSchema),
  series: z.array(SuggestionSchema),
  /** still in the library to watch */
  library: z.array(SuggestionSchema),
  /** more is on its way: ask again in a moment */
  pending: z.boolean(),
});
export type Suggestions = z.infer<typeof SuggestionsSchema>;

/** `GET /api/suggestions/similar/<item>`: "More like this" on a title's page, from the library and outside it. */
export const SimilarSchema = z.object({ items: z.array(SuggestionSchema), pending: z.boolean() });
export type Similar = z.infer<typeof SimilarSchema>;

export const OpenedSchema = z.object({ id: z.string() });

/** What someone did for a title, as far as the player names it. */
export const PersonJobSchema = z.enum(["actor", "director", "writer"]);
export type PersonJob = z.infer<typeof PersonJobSchema>;
const creditFields = { jobs: z.array(PersonJobSchema), /** the character */ role: z.string().nullable() };

/** `GET /api/people/<id>`: someone from a title's `people`, and what the library has with them. */
export const PersonDetailSchema = z.object({
  id: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  /** days, "1970-05-02" */
  born: z.string().nullable(),
  died: z.string().nullable(),
  birthplace: z.string().nullable(),
  biography: z.string().nullable(),
  /** the most frequent first */
  jobs: z.array(PersonJobSchema),
  /** films and series, the newest first, appearances as themselves last */
  library: z.array(MediaCardSchema.extend(creditFields)),
});
export type PersonDetail = z.infer<typeof PersonDetailSchema>;
export type PersonCard = PersonDetail["library"][number];

/** `GET /api/people/<id>/more`: their other titles, a question of its own because it asks beyond Jellyfin. */
export const PersonMoreSchema = z.object({
  /** in the library too, whose entry does not name the person */
  library: PersonDetailSchema.shape.library,
  titles: z.array(
    SuggestionSchema.extend({
      ...creditFields,
      /** someone asked for it already */
      requested: z.boolean(),
    }),
  ),
});
export type PersonMore = z.infer<typeof PersonMoreSchema>;
export type PersonTitle = PersonMore["titles"][number];

export const LibraryKindSchema = z.enum(["films", "series"]);
export type LibraryKind = z.infer<typeof LibraryKindSchema>;
export const LibrarySortSchema = z.enum(["added", "name", "year", "rating"]);
export type LibrarySort = z.infer<typeof LibrarySortSchema>;
export const LIBRARY_PAGE_SIZE = 60;

export const LibraryPageSchema = z.object({
  items: z.array(MediaCardSchema),
  total: z.number().int(),
  start: z.number().int(),
  /** Jellyfin is converting a film for somebody right now: only what one sees is worth its time, nothing ahead of that */
  busy: z.boolean().optional(),
});
export type LibraryPage = z.infer<typeof LibraryPageSchema>;

export const TrackSchema = z.object({
  index: z.number().int(),
  /** the track's own title from the file, if any; the SPA builds its label from language, codec and channels */
  title: z.string().nullable(),
  /** two-letter lower case ("en"), null when unknown */
  language: z.string().nullable(),
  codec: z.string().nullable(),
  channels: z.number().int().nullable(),
  isDefault: z.boolean(),
  isForced: z.boolean(),
  /** subtitles: text tracks are sent as WebVTT; image tracks (PGS) need a burn-in */
  isText: z.boolean(),
});
export type Track = z.infer<typeof TrackSchema>;

export const VersionSchema = z.object({
  id: z.string(),
  origin: z.enum(["local", "stream"]),
  /** the stream's name as the add-on wrote it (trimmed), or the file's version name; data, not a sentence */
  name: z.string().nullable(),
  height: z.number().int().nullable(),
  /** "DV", "HDR10+", "HDR10", "HDR", or null for SDR/unknown */
  hdr: z.string().nullable(),
  videoCodec: z.string().nullable(),
  sizeGb: z.number().nullable(),
  audio: z.array(TrackSchema),
  subtitles: z.array(TrackSchema),
  /** audio languages, two-letter: from the tracks, or read from the stream name when the tracks are not known yet */
  languages: z.array(z.string()),
  /** a file from the user's debrid account whose name does not prove it is this film: offered, never started by itself */
  unsure: z.boolean(),
  /** the file's own length; null until Jellyfin has looked into it */
  runtimeTicks: z.number().int().nullable(),
  /** what the file needs on average, bits per second with sound; null when unknown */
  bitrate: z.number().int().nullable(),
  /**
   * What the stream's name says, up to an hour old: whether the debrid service has the file, or would have to fetch it
   * first. Null or absent when it says nothing.
   */
  ready: z.boolean().nullish(),
});
export type Version = z.infer<typeof VersionSchema>;

/** The version a resume point belongs to: `id` is null when it is not in the list any more. */
export const LastVersionSchema = z.object({ id: z.string().nullable(), runtimeTicks: z.number().int().nullable() });
export type LastVersion = z.infer<typeof LastVersionSchema>;

export const PersonSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** "Director", "Writer", or the character name of an actor */
  role: z.string().nullable(),
  kind: z.enum(["actor", "director", "writer", "other"]),
  image: z.string().nullable(),
});
export type Person = z.infer<typeof PersonSchema>;

export const SeasonSchema = z.object({
  id: z.string(),
  name: z.string(),
  index: z.number().int().nullable(),
  /** every episode of it; absent on an older server */
  played: z.boolean().optional(),
});
export type Season = z.infer<typeof SeasonSchema>;

export const EpisodeSchema = MediaCardSchema;
export type Episode = MediaCard;

export const ItemDetailSchema = MediaCardSchema.extend({
  tagline: z.string().nullable(),
  people: z.array(PersonSchema),
  versions: z.array(VersionSchema),
  seasons: z.array(SeasonSchema),
  resumeTicks: z.number().int().nullable(),
  lastVersion: LastVersionSchema.nullable(),
  /** the title's length as its metadata has it */
  runtimeTicks: z.number().int().nullable(),
  /** series: the episode "Play" starts (next up, else the first) */
  playTarget: MediaCardSchema.nullable(),
  /** the default audio track's language of a local file, for "original" in the preferences; null when unknown */
  originalLanguage: z.string().nullable(),
  /** with the feature `requests`: Seerr's TMDB id, so the detail page can offer "request the rest" (series) */
  tmdbId: z.number().int().nullable(),
});
export type ItemDetail = z.infer<typeof ItemDetailSchema>;

export const EpisodesSchema = z.object({ episodes: z.array(EpisodeSchema) });

/** `GET /api/series/<id>/next?episode=<id>`: what to play after an episode; null after the last one there is. */
export const NextEpisodeSchema = z.object({ next: EpisodeSchema.nullable() });
export type NextEpisode = z.infer<typeof NextEpisodeSchema>;

/** `GET /api/search?q=`: the library first, then (feature `streaming`) the catalogue Gelato adds. */
export const SearchSchema = z.object({
  library: z.array(MediaCardSchema),
  catalog: z.array(MediaCardSchema),
});
export type SearchResult = z.infer<typeof SearchSchema>;

/** `GET /api/search/suggest?q=&from=library|catalog`: titles that fit what is typed so far, the best first. */
export const TitleSuggestionsSchema = z.object({
  items: z.array(SuggestionSchema),
  /** not everybody has answered yet: ask again in a moment */
  pending: z.boolean(),
});
export type TitleSuggestions = z.infer<typeof TitleSuggestionsSchema>;

/** `POST /api/search/history`: this search was used. */
export const SearchedSchema = z.object({
  q: z
    .string()
    .max(1024)
    .transform((q) => q.replace(/[\s\p{Cc}]+/gu, " ").trim())
    .pipe(z.string().min(2).max(200)),
});
/** `GET /api/search/history`: the account's own last searches, last first; `DELETE …/history/<id>` takes
 * one out, `DELETE …/history` all. */
export const SearchHistorySchema = z.object({ searches: z.array(z.object({ id: z.string(), q: z.string() })) });
export type SearchHistory = z.infer<typeof SearchHistorySchema>;

export const FavoriteRequestSchema = z.object({ on: z.boolean() });

/** `POST /api/items/<id>/played` for a film, an episode, or a season or series with all its episodes. */
export const PlayedRequestSchema = z.object({ on: z.boolean() });

// ------------------------------------------------------------------ play

export const PlayMethodSchema = z.enum(["DirectPlay", "DirectStream", "Transcode"]);
export type PlayMethod = z.infer<typeof PlayMethodSchema>;

export const PlayRequestSchema = z.object({
  mediaSourceId: z.string().min(1).max(64),
  audioIndex: z.number().int().min(-1).max(999).optional(),
  /** -1 = none; always sent (otherwise Jellyfin applies a remembered image track and burns it in) */
  subtitleIndex: z.number().int().min(-1).max(999),
  startTicks: z.number().int().min(0).optional(),
  /** Jellyfin DeviceProfile built by src/player/device-profile.ts; passed through */
  profile: z.record(z.string(), z.unknown()),
  maxBitrate: z.number().int().positive().max(200_000_000),
});
export type PlayRequest = z.infer<typeof PlayRequestSchema>;

export const SubtitleOutSchema = TrackSchema.extend({
  /** relative `/jf/…/Stream.vtt` for text tracks, null for image tracks */
  url: z.string().nullable(),
});

export const PlayResponseSchema = z.object({
  playSessionId: z.string(),
  mediaSourceId: z.string(),
  method: PlayMethodSchema,
  /** relative `/jf/…` address, never with a token; for an app with a ticket (docs/player.md §2.4.1) */
  url: z.string(),
  hls: z.boolean(),
  videoTranscode: z.boolean(),
  audio: z.array(TrackSchema),
  subtitles: z.array(SubtitleOutSchema),
  audioIndex: z.number().int().nullable(),
  subtitleIndex: z.number().int(),
  runtimeTicks: z.number().int().nullable(),
  /** bits per second the client has to receive, for the buffering hint */
  bitrate: z.number().nullable(),
  /** source frame rate, to turn the encoder's frame rate into "× real time" */
  fps: z.number().nullable(),
  /** the source is a stream from the internet, not a file on the server */
  remote: z.boolean(),
});
export type PlayResponse = z.infer<typeof PlayResponseSchema>;

/** The most `GET /api/speed?bytes=` answers with. */
export const SPEED_MAX_BYTES = 2 * 1024 * 1024;

/** What Jellyfin's encoder does for one playback; `transcode: null` when nothing is encoded for it. */
export const PlayHealthSchema = z.object({
  transcode: z
    .object({
      speed: z.number().nullable(),
      /** how far into the film it is, in percent; as long as it changes, the encoder works */
      reached: z.number().nullish(),
      videoDirect: z.boolean(),
      hardware: z.boolean(),
    })
    .nullable(),
});
export type PlayHealth = z.infer<typeof PlayHealthSchema>;

/** `POST /api/items/<id>/warm`: this version will probably be played next. */
export const WarmRequestSchema = z.object({
  mediaSourceId: z.string().min(1).max(64),
  /** answer once it has been looked into: the title's versions then say which tracks it has */
  wait: z.boolean().optional(),
});

export const ProgressRequestSchema = z.object({
  event: z.enum(["start", "progress", "stop"]),
  mediaSourceId: z.string().min(1).max(64),
  playSessionId: z.string().min(1).max(64),
  positionTicks: z.number().int().min(0),
  isPaused: z.boolean(),
  method: PlayMethodSchema,
  audioIndex: z.number().int().nullable(),
  subtitleIndex: z.number().int(),
  /**
   * Jellyfin is told nothing: a clip instead of the title would mark that as watched, and a look into a version of
   * another length would erase the title's position.
   */
  silent: z.boolean().optional(),
  /**
   * When this was, in ms, for a film that was watched without a connection and is reported afterwards (docs/player.md
   * §2.4.6). Dropped when the title was played somewhere else since.
   */
  at: z.number().int().positive().optional(),
});
export type ProgressRequest = z.infer<typeof ProgressRequestSchema>;

// ------------------------------------------------------------------ downloads (docs/player.md §2.4.6)

/** One size a title can be loaded in. */
export const DownloadChoiceSchema = z.object({
  /** one of the steps of the player's quality menu; null = the file as it is */
  maxBitrate: z.number().int().nullable(),
  height: z.number().int().nullable(),
  /** the size; at most this where `exact` is false; null when nobody knows */
  bytes: z.number().int().nullable(),
  exact: z.boolean(),
  container: z.string(),
});
export type DownloadChoice = z.infer<typeof DownloadChoiceSchema>;

/** `GET /api/items/<id>/downloads`. */
export const DownloadOptionsSchema = z.object({
  mediaSourceId: z.string(),
  choices: z.array(DownloadChoiceSchema),
  audio: z.array(TrackSchema),
  subtitles: z.array(TrackSchema),
  /** what the household's languages lead to; null = the file's default */
  audioIndex: z.number().int().nullable(),
  /** a download has no subtitles unless asked for; this is the one to offer first then, null when there is none */
  suggestedSubtitle: z.number().int().nullable(),
  /** the film comes from the internet: for a text subtitle the server has to fetch all of it first */
  remote: z.boolean(),
  /**
   * The debrid service does not have this version yet. It can be asked for all the same and then waits for the service.
   * The sizes are guesses and the tracks are not known.
   */
  pending: z.boolean().nullish(),
});
export type DownloadOptions = z.infer<typeof DownloadOptionsSchema>;

/** `POST /api/downloads`. */
export const DownloadRequestSchema = z.object({
  itemId: z.string().regex(/^[0-9a-f]{32}$/),
  mediaSourceId: z.string().min(1).max(64),
  maxBitrate: z.number().int().positive().max(200_000_000).nullable(),
  audioIndex: z.number().int().min(0).max(999).nullish(),
  subtitleIndex: z.number().int().min(-1).max(999).default(-1),
  /** the subtitle becomes part of the picture instead of a file of its own */
  burnIn: z.boolean().default(false),
  /** for a version whose tracks are not known yet (`pending`): the language to take, or `original` */
  audioLanguage: z
    .string()
    .regex(/^(original|[a-z]{2})$/)
    .nullish(),
});
export type DownloadRequest = z.input<typeof DownloadRequestSchema>;

export const DownloadStateSchema = z.enum(["queued", "converting", "ready", "failed"]);
export const DownloadWaitingSchema = z.enum(["queue", "playback", "sign-in", "retry"]);
export const DownloadErrorSchema = z.enum(["source", "storage", "gone"]);

export const DownloadSchema = z.object({
  id: z.string(),
  state: DownloadStateSchema,
  /** what a queued one waits for */
  waiting: DownloadWaitingSchema.nullable(),
  /** why it failed */
  error: DownloadErrorSchema.nullable(),
  /**
   * More, for a better sentence. While it is `queued` (`waiting` is then `retry`): `not-ready`, the debrid service does not
   * have this version yet, and it starts by itself once it does. When it `failed`: `given-up`, the service did not have it
   * in two days, `version-gone`, the title is there but not this version of it any more, or `not-ready`. A reader takes
   * one it does not know for null; there may be more.
   */
  detail: z.string().nullish(),
  item: z.object({
    id: z.string(),
    kind: ItemKindSchema,
    name: z.string(),
    year: z.number().int().nullable(),
    seriesName: z.string().nullable(),
    season: z.number().int().nullable(),
    episode: z.number().int().nullable(),
    poster: z.string().nullable(),
    runtimeTicks: z.number().int().nullable(),
  }),
  mediaSourceId: z.string(),
  maxBitrate: z.number().int().nullable(),
  height: z.number().int().nullable(),
  audio: TrackSchema.nullable(),
  subtitle: TrackSchema.nullable(),
  burnedIn: z.boolean(),
  /** 0 to 1, of the conversion */
  progress: z.number().min(0).max(1),
  secondsLeft: z.number().int().nullable(),
  bytes: z.number().int().nullable(),
  exact: z.boolean(),
  fileName: z.string(),
  contentType: z.string(),
  /** once it is ready; for an app with a ticket */
  url: z.string().nullable(),
  /** once it is ready, unless the subtitle is part of the picture, or could not be had */
  subtitleUrl: z.string().nullable(),
  /** ms */
  createdAt: z.number().int(),
  expiresAt: z.number().int().nullable(),
  /**
   * How many of the user's devices want it: `DELETE` then takes off only the one that asks. Absent on an older server, and
   * for a download from before this: there it is gone for all of them.
   */
  devices: z.number().int().optional(),
});
export type Download = z.infer<typeof DownloadSchema>;
export const DownloadsSchema = z.object({ downloads: z.array(DownloadSchema) });

// ------------------------------------------------------------------ watch history (docs/player.md §2.7i)

export const HISTORY_PAGE_SIZE = 40;
const UserIdSchema = z.string().regex(/^[0-9a-f]{32}$/);

/** What was watched, as it was called then: a title that has left the library keeps its name here. */
export const HistoryTitleSchema = z.object({
  kind: z.enum(["Movie", "Episode"]),
  name: z.string().max(300),
  year: z.number().int().nullable(),
  seriesName: z.string().max(300).nullable(),
  season: z.number().int().nullable(),
  episode: z.number().int().nullable(),
});
export type HistoryTitle = z.infer<typeof HistoryTitleSchema>;

export const HistoryEntrySchema = z.object({
  id: z.string(),
  person: z.object({ id: z.string(), name: z.string() }),
  /** when it began, ms; null when nobody knows */
  at: z.number().int().nullable(),
  /** false: from before Loge kept a history. Then only the day of `at` counts, and it may be the day it was marked. */
  timeKnown: z.boolean(),
  /** watched to the end; null when nobody knows */
  finished: z.boolean().nullable(),
  /** 0 to 1: how far, when it was not finished */
  progress: z.number().min(0).max(1).nullable(),
  item: HistoryTitleSchema.extend({
    /** null when whoever asks cannot open it (any more) */
    id: z.string().nullable(),
    poster: z.string().nullable(),
  }),
});
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

/**
 * `GET /api/history?user=<id>&before=<next>`: newest first. Administrators get the household, or one person with `user`.
 * Everybody else gets their own; somebody else's is 403. `DELETE /api/history` deletes one's own.
 */
export const HistorySchema = z.object({
  entries: z.array(HistoryEntrySchema),
  /** for the next page; null on the last */
  next: z.string().nullable(),
  /** for administrators: who has something in it */
  people: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type History = z.infer<typeof HistorySchema>;

/** `GET /internal/history`: up to when (ms) the player has what Jellyfin logged; null before the first time. */
export const HistoryStateSchema = z.object({ until: z.number().int().nullable() });

export const HISTORY_CHUNK = 50;
/** One playback as Jellyfin tells it (src/wire/history.ts). */
export const HistoryPlaySchema = z.object({
  userId: UserIdSchema,
  itemId: UserIdSchema,
  title: HistoryTitleSchema,
  start: z.number().int().nullable(),
  end: z.number().int().nullable(),
  /** false: only that it was watched, from the title's own data; `start` is Jellyfin's date for that, if it has one */
  exact: z.boolean(),
  finished: z.boolean().nullable(),
  progress: z.number().min(0).max(1).nullable(),
});
export type HistoryPlay = z.infer<typeof HistoryPlaySchema>;
/** `POST /internal/history`, from the controller. */
export const HistoryPushSchema = z.object({
  /** every account Jellyfin has; the history of others goes */
  users: z.array(z.object({ id: UserIdSchema, name: z.string().max(256) })).max(500),
  plays: z.array(HistoryPlaySchema).max(HISTORY_CHUNK),
  /** with the last part of a run */
  until: z.number().int().nullable(),
});
export type HistoryPush = z.infer<typeof HistoryPushSchema>;

// ------------------------------------------------------------------ requests (feature `requests`, Seerr)

export const RequestStateSchema = z.enum([
  "pending",
  "approved",
  "declined",
  "waiting",
  "processing",
  "available",
  "failed",
]);
export type RequestState = z.infer<typeof RequestStateSchema>;

/** A title Seerr knows. `poster` is relative (`/api/requests/image/w342/<file>`). */
export const CatalogTitleSchema = z.object({
  mediaType: z.enum(["movie", "tv"]),
  tmdbId: z.number().int(),
  title: z.string(),
  year: z.number().int().nullable(),
  overview: z.string().nullable(),
  poster: z.string().nullable(),
  /** what Seerr says about it: not there, requested (by anyone), partly or fully available */
  availability: z.enum(["unknown", "pending", "processing", "partial", "available"]),
  /** the Jellyfin item when it is in the library, so the SPA can link to it */
  libraryId: z.string().nullable(),
});
export type CatalogTitle = z.infer<typeof CatalogTitleSchema>;

export const RequestSearchSchema = z.object({ results: z.array(CatalogTitleSchema) });

export const SeasonPickSchema = z.union([z.literal("all"), z.array(z.number().int().min(0).max(200)).min(1).max(200)]);

export const CreateRequestSchema = z.object({
  mediaType: z.enum(["movie", "tv"]),
  tmdbId: z.number().int().positive(),
  seasons: SeasonPickSchema.optional(),
});
export type CreateRequest = z.infer<typeof CreateRequestSchema>;

export const MyRequestSchema = z.object({
  id: z.number().int(),
  state: RequestStateSchema,
  title: CatalogTitleSchema,
  seasons: z.array(z.number().int()).nullable(),
  createdAt: z.string(),
  /** only pending requests can be withdrawn */
  canCancel: z.boolean(),
});
export type MyRequest = z.infer<typeof MyRequestSchema>;

export const MyRequestsSchema = z.object({ requests: z.array(MyRequestSchema) });

/** Answer to `POST /api/requests`. */
export const CreatedRequestSchema = z.object({ request: MyRequestSchema });

/** `GET /api/requests/tv/:tmdbId`: the seasons Seerr knows, for the season picker. */
export const TvSeasonsSchema = z.object({
  seasons: z.array(
    z.object({
      number: z.number().int(),
      episodes: z.number().int(),
      availability: CatalogTitleSchema.shape.availability,
    }),
  ),
});

// ------------------------------------------------------------------ client log

export const ClientLogEntrySchema = z.object({
  level: z.enum(["error", "warn", "info"]),
  message: z.string().max(2000),
  /** route or component, no query strings */
  where: z.string().max(200).optional(),
  at: z.string().max(40).optional(),
});
export const ClientLogSchema = z.object({ entries: z.array(ClientLogEntrySchema).min(1).max(20) });
