// A fake Jellyfin for the player's tests: the endpoints the player calls, with invented users, titles and ids. Some
// answers carry what must never reach a browser (a `Path` with a debrid-style link, `ApiKey=` in HLS addresses and
// playlists), so the tests can check it is gone. Every request is recorded.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { PlayerSettings } from "../../src/player/contracts.ts";
import { parseCidr } from "../../src/player/net.ts";
import { createPlayer } from "../../src/player/server.ts";
import { fakeCatalogue } from "./catalogue.ts";
import { initSegment, piece } from "./mp4.ts";
import { fakeSeerr } from "./seerr.ts";

export const hex = (n: number): string => n.toString(16).padStart(32, "0");

export const USERS = {
  ada: { id: "a".repeat(32), name: "ada", password: "ada-password", admin: false },
  ben: { id: "b".repeat(32), name: "ben", password: "ben-password", admin: true },
} as const;

export const IDS = {
  film: hex(0x101),
  streamFilm: hex(0x102),
  deadFilm: hex(0x103),
  series: hex(0x201),
  seriesGelato: hex(0x202),
  season: hex(0x211),
  episode: hex(0x221),
  source: hex(0x301),
  streamSource: hex(0x302),
  person: hex(0x401),
} as const;

/** What a debrid link in a stream's path looks like; it must never appear in an answer. */
export const SECRET_PATH = "https://debrid.example/resolve/SECRETDEBRIDKEY/abc/film.mkv";
export const LOCAL_PATH = "/srv/media/films/Invented Film (2001)/Invented Film.mkv";

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: string;
}

const tokenOf = (h: Headers): string | null => /Token="([^"]+)"/.exec(h.get("authorization") ?? "")?.[1] ?? null;

function film(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    Id: id,
    Name: name,
    Type: "Movie",
    ServerId: "f".repeat(32),
    Path: LOCAL_PATH,
    ProductionYear: 2001,
    Overview: "An invented film for tests.",
    Genres: ["Drama"],
    RunTimeTicks: 6_000_000_000 * 9,
    CommunityRating: 7.25,
    OfficialRating: "PG",
    LocationType: "FileSystem",
    ImageTags: { Primary: "tagprimary1" },
    BackdropImageTags: ["tagbackdrop1"],
    ProviderIds: { Tmdb: "1234" },
    UserData: { PlayedPercentage: 25, PlaybackPositionTicks: 100, Played: false, IsFavorite: false },
    ...extra,
  };
}

const localSource = {
  Id: IDS.source,
  Name: "Invented Film 1080p",
  Path: LOCAL_PATH,
  Protocol: "File",
  Container: "mkv",
  Size: 4_200_000_000,
  Bitrate: 8_000_000,
  RunTimeTicks: 54_000_000_000,
  SupportsDirectPlay: true,
  SupportsDirectStream: true,
  DefaultAudioStreamIndex: 1,
  MediaStreams: [
    { Type: "Video", Index: 0, Codec: "h264", Width: 1920, Height: 800, VideoRangeType: "SDR", RealFrameRate: 24 },
    { Type: "Audio", Index: 1, Codec: "eac3", Language: "ger", Channels: 6, IsDefault: true, Title: "Main" },
    { Type: "Audio", Index: 2, Codec: "aac", Language: "eng", Channels: 2 },
    { Type: "Subtitle", Index: 3, Codec: "subrip", Language: "eng", IsTextSubtitleStream: true },
    { Type: "Subtitle", Index: 4, Codec: "PGSSUB", Language: "fre", IsTextSubtitleStream: false, IsForced: true },
  ],
};

const streamSource = {
  Id: IDS.streamSource,
  Name: "⚡ 2160p WEB-DL DV HDR10 🇬🇧 🇩🇪 18.4 GB",
  Path: SECRET_PATH,
  Protocol: "Http",
  IsRemote: true,
  Container: "mkv",
  MediaStreams: [],
};

/** Jellyfin writes the user's own token into HLS addresses and playlists (spike 3b). */
const transcodingUrl = (id: string, token: string) =>
  `/videos/${id}/master.m3u8?DeviceId=dev&MediaSourceId=${IDS.streamSource}&VideoCodec=h264&VideoBitrate=6000000&AudioBitrate=192000&TranscodeReasons=VideoCodecNotSupported&ApiKey=${token}`;

export function fakeJellyfin() {
  const calls: Call[] = [];
  const tokens = new Map<string, string>(); // token → user id
  let nextToken = 1;
  let down = false;
  const state = {
    favorite: new Set<string>(),
    /** marked by hand: a film, an episode, or all of a season or series */
    marked: new Map<string, boolean>(),
    playbackBodies: [] as unknown[],
    hidden: new Set<string>(),
    /** what a user watched: `name` → item ids, last first; films among `begun` only have a resume point */
    watched: new Map<string, string[]>(),
    begun: new Set<string>(),
    /** what `SortBy=DatePlayed` lists, last first */
    history: null as Record<string, unknown>[] | null,
    policy: {} as Record<string, unknown>,
    /** titles outside the library, found by their name or their director as with the streaming plugin */
    catalogue: [] as Record<string, unknown>[],
    /** more titles of the library, episodes too; found by who is in them */
    library: [] as Record<string, unknown>[],
    /** what is known of people, by id */
    persons: {} as Record<string, Record<string, unknown>>,
    personDown: false,
    empty: false,
    /** the account may do nothing right now (its hours, or no access from outside): 403 to a good token */
    closed: false,
    /** `/Users/Me` alone gives no useful answer, while films still come */
    meDown: false,
    /** `/Items` answers these questions with 503, while the rest still comes */
    listDown: null as ((query: URLSearchParams) => boolean) | null,
    /** what PlaybackInfo waits for before it answers */
    hang: null as Promise<void> | null,
    /** when anybody played any title last */
    lastPlayed: null as string | null,
    /** converting for a download: how many pieces a film has, how each is encoded, and what happens on the way */
    pieces: 5,
    noSubtitles: false,
    encoding: "one",
    /** the pieces' header cannot be had right now */
    noInit: false,
    /** a piece for watching waits for this */
    piece: null as Promise<void> | null,
    /** how far the encoder is each time somebody asks, for a film that has not begun to play */
    reached: null as (() => number | null) | null,
    /** what Jellyfin knows of a file other than usual: its length, its bitrate, a stream's row and name */
    source: {} as {
      Id?: string;
      RunTimeTicks?: number | null;
      Bitrate?: number | null;
      ETag?: string;
      Name?: string;
      Path?: string;
    },
    /** the streamed film's versions, when they are not the usual one */
    versions: null as Record<string, unknown>[] | null,
    /** how long the converted film is */
    seconds: 5400,
    /** what lies behind an original's address: its content, its date, a refusal, or a range nobody asked for */
    original: {} as { data?: string; date?: string; status?: number; shift?: number },
    /** called for every piece before it is answered; a number is the status of a refusal */
    onPiece: null as ((n: number) => number | undefined | Promise<number | undefined>) | null,
    /** a copied film's pieces begin to come and then stand still */
    stalls: false,
    /** the pieces given out, and the encoders that run: device id → title */
    given: [] as number[],
    encoders: new Map<string, string>(),
    mostEncoders: 0,
    /** a film Jellyfin only repacks: how long it is, and where its keyframes are */
    copied: null as { seconds: number; keys: number[] } | null,
    /** its encoders, by play session: when each piece begins that lies on the disk, and the piece it started with last */
    runs: new Map<string, { first: number; starts: Map<number, number>; times: number }>(),
  };
  /** Like Jellyfin: starts again for a piece before the first or far ahead, at the keyframe there, and cuts from there on. */
  const beginOf = (n: number, session: string): number => {
    const { keys } = state.copied as { keys: number[] };
    const run = state.runs.get(session) ?? { first: Number.POSITIVE_INFINITY, starts: new Map(), times: 0 };
    state.runs.set(session, run);
    // What lies there is given out, whoever made it.
    const there = run.starts.get(n);
    if (there !== undefined) return there;
    const last = Math.max(...[...run.starts.keys()].filter((i) => i < n));
    if (n < run.first || n > last + 4) {
      const begin = keys.findLast((k) => k <= n * 6 + 0.5) ?? 0;
      Object.assign(run, { first: n, times: run.times + 1 });
      run.starts.set(n, begin);
      return begin;
    }
    for (let i = last + 1; i <= n; i++) {
      const before = run.starts.get(i - 1) as number;
      run.starts.set(i, keys.find((k) => k >= before + 6) ?? before + 6);
    }
    return run.starts.get(n) as number;
  };
  let nextPlay = 0;

  const app = new Hono();
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    const body = c.req.method === "GET" || c.req.method === "HEAD" ? "" : await c.req.raw.clone().text();
    calls.push({ method: c.req.method, path: url.pathname, query: url.searchParams, headers: c.req.raw.headers, body });
    if (down || (url.pathname === "/Items" && state.listDown?.(url.searchParams))) return c.text("down", 503);
    await next();
  });

  const user = (c: { req: { raw: Request } }) => {
    const token = tokenOf(c.req.raw.headers);
    const id = token ? tokens.get(token) : undefined;
    return Object.values(USERS).find((u) => u.id === id) ?? null;
  };
  const userDto = (u: (typeof USERS)[keyof typeof USERS]) => ({
    Id: u.id,
    Name: u.name,
    ServerId: "f".repeat(32),
    Policy: { IsAdministrator: u.admin, IsDisabled: false, AuthenticationProviderId: "x", ...state.policy },
  });

  app.post("/Users/AuthenticateByName", async (c) => {
    const b = (await c.req.json()) as { Username: string; Pw: string };
    const u = Object.values(USERS).find((x) => x.name === b.Username.toLowerCase());
    if (!u || u.password !== b.Pw) return c.text("Error processing request.", 401);
    const token = `jftoken${String(nextToken++).padStart(26, "0")}`;
    tokens.set(token, u.id);
    return c.json({ User: userDto(u), AccessToken: token, ServerId: "f".repeat(32), SessionInfo: { Id: "x" } });
  });

  app.get("/Users/Me", (c) => {
    const u = user(c);
    if (state.meDown) return c.text("down", 503);
    if (u && state.closed) return c.body(null, 403);
    return u ? c.json(userDto(u)) : c.body(null, 401);
  });

  app.post("/Sessions/Logout", (c) => {
    const token = tokenOf(c.req.raw.headers);
    if (token) tokens.delete(token);
    return c.body(null, 204);
  });

  app.get("/System/Info/Public", (c) => c.json({ Version: "12.2.0", ServerName: "test", Id: "f".repeat(32) }));
  app.get("/System/Info", (c) => c.json({ Version: "12.2.0", OperatingSystem: "SECRET-SYSTEM-INFO" }));

  // Everything below needs a signed-in user, as in Jellyfin (except the media paths further down).
  const authed = new Hono();
  authed.use("*", async (c, next) => {
    if (!user(c)) return c.body(null, 401);
    if (state.closed) return c.body(null, 403);
    await next();
  });

  const items = {
    [IDS.film]: film(IDS.film, "Invented Film", { MediaSources: [localSource], People: people() }),
    [IDS.streamFilm]: film(IDS.streamFilm, "Streamed Film", {
      LocationType: "Remote",
      Path: SECRET_PATH,
      MediaSources: [streamSource],
      ProviderIds: { Tmdb: "5678" },
    }),
    [IDS.deadFilm]: film(IDS.deadFilm, "Dead Stream", { LocationType: "Remote", MediaSources: [] }),
    [IDS.series]: {
      Id: IDS.series,
      Name: "Invented Series",
      Type: "Series",
      LocationType: "FileSystem",
      Path: "/srv/media/series/Invented Series",
      ProviderIds: { Tmdb: "999", Tvdb: "777" },
      RecursiveItemCount: 10,
      ImageTags: { Primary: "tagseries1" },
    },
    [IDS.seriesGelato]: {
      Id: IDS.seriesGelato,
      Name: "Invented Series",
      Type: "Series",
      LocationType: "Remote",
      Path: SECRET_PATH,
      ProviderIds: { Tmdb: "999" },
      RecursiveItemCount: 3,
    },
  } as Record<string, Record<string, unknown>>;

  function people() {
    return [
      { Id: IDS.person, Name: "Invented Actor", Role: "Hero", Type: "Actor", PrimaryImageTag: "tagperson1" },
      { Id: hex(0x402), Name: "Invented Director", Type: "Director" },
      { Id: hex(0x403), Name: "Invented Producer", Type: "Producer" },
    ];
  }

  const episode = {
    Id: IDS.episode,
    Name: "Pilot",
    Type: "Episode",
    SeriesId: IDS.series,
    SeriesName: "Invented Series",
    SeriesPrimaryImageTag: "tagseries1",
    IndexNumber: 1,
    ParentIndexNumber: 1,
    Path: "/srv/media/series/Invented Series/S01E01.mkv",
    ImageTags: { Primary: "tagepisode1" },
    UserData: { LastPlayedDate: "2026-12-01T00:00:00Z" },
  };

  const season = { Id: IDS.season, Name: "Season 1", Type: "Season", IndexNumber: 1 };
  const list = (xs: unknown[]) => ({ Items: xs, TotalRecordCount: xs.length, StartIndex: 0 });
  /** as Jellyfin says it once somebody marked it */
  const seen = <T extends Record<string, unknown>>(x: T): T => {
    const Played = state.marked.get(String(x.Id));
    if (Played === undefined) return x;
    return { ...x, UserData: { ...(x.UserData as object), Played, PlaybackPositionTicks: 0, PlayedPercentage: 0 } };
  };

  authed.get("/UserItems/Resume", (c) =>
    c.json(list(state.empty || state.marked.has(IDS.film) ? [] : [items[IDS.film]])),
  );
  authed.get("/Shows/NextUp", (c) => c.json(list(state.empty || state.marked.get(IDS.episode) ? [] : [episode])));
  authed.get("/Items/Latest", (c) => c.json(state.empty ? [] : [items[IDS.film], items[IDS.streamFilm]]));
  authed.get("/Items", (c) => {
    const q = new URL(c.req.url).searchParams;
    const types = (q.get("IncludeItemTypes") ?? "").split(",");
    const term = q.get("SearchTerm");
    const filter = q.get("Filters");
    const every = [...Object.values(items), ...state.library, ...state.catalogue];
    const ids = q.get("Ids")?.split(",");
    if (ids) return c.json(list([...every, episode].filter((x) => ids.includes(String(x.Id)))));
    const person = q.get("PersonIds");
    if (person) {
      const names = (x: Record<string, unknown>) =>
        (x.People as { Id: string }[] | undefined)?.some((p) => p.Id === person);
      const held = [...Object.values(items), ...state.library].filter(
        (x) => names(x) && !state.hidden.has(`${user(c)?.name}:${x.Id}`),
      );
      // the streaming plugin answers only a question without anything but the person, the kinds and the page
      const theirs = q.has("ExcludeLocationTypes") ? held : [...held, ...state.catalogue];
      return c.json(list(theirs.filter((x) => types.includes(String(x.Type)))));
    }
    if (filter === "IsPlayed" || filter === "IsResumable") {
      const seen = (state.watched.get(user(c)?.name ?? "") ?? []).filter(
        (id) => state.begun.has(id) === (filter === "IsResumable"),
      );
      return c.json(
        list(
          seen
            .slice(Number(q.get("StartIndex") ?? 0))
            .slice(0, Number(q.get("Limit") ?? seen.length))
            .flatMap((id, i) => {
              const x = every.find((e) => e.Id === id);
              const day = new Date(Date.UTC(2026, 11, 20) - i * 86_400_000).toISOString();
              const UserData = { Played: filter === "IsPlayed", LastPlayedDate: day };
              if (types.includes(String(x?.Type))) return [{ ...x, UserData }];
              return types.includes("Episode") && x?.Type === "Series" ? [{ ...episode, SeriesId: id, UserData }] : [];
            }),
        ),
      );
    }
    if (state.history && q.get("SortBy") === "DatePlayed") {
      const from = Number(q.get("StartIndex") ?? 0);
      return c.json(list(state.history.slice(from, from + Number(q.get("Limit")))));
    }
    if (state.empty && term === null) return c.json(list([]));
    if (term !== null && !term.startsWith("local:")) {
      const hits = state.catalogue.filter((x) => types.includes(String(x.Type)) && x.Name === term);
      if (hits.length > 0) return c.json(list(hits));
    }
    let all = [...Object.values(items), ...state.library].filter(
      (x) => types.includes(String(x.Type)) && !state.hidden.has(`${user(c)?.name}:${x.Id}`),
    );
    if (types.includes("Episode")) all = [...all, episode];
    if (term?.startsWith("local:")) all = all.filter((x) => x.LocationType !== "Remote");
    return c.json(list(all));
  });
  authed.get("/Items/:id", (c) => {
    // a title this user may not see: in a library not shared with them, or above their age limit
    if (state.hidden.has(`${user(c)?.name}:${c.req.param("id")}`)) return c.body(null, 404);
    const person = state.persons[c.req.param("id")];
    if (person && state.personDown) return c.text("down", 503);
    if (person) return c.json({ Id: c.req.param("id"), Type: "Person", ...person });
    const found: Record<string, unknown> | undefined =
      items[c.req.param("id")] ??
      state.library.find((x) => x.Id === c.req.param("id")) ??
      state.catalogue.find((x) => x.Id === c.req.param("id")) ??
      [episode, season].find((x) => x.Id === c.req.param("id"));
    if (!found) return c.body(null, 404);
    const item = seen(found);
    if (state.versions && c.req.param("id") === IDS.streamFilm)
      return c.json({ ...item, MediaSources: state.versions });
    const { lastPlayed: LastPlayedDate } = state;
    return c.json(LastPlayedDate ? { ...item, UserData: { ...(item.UserData as object), LastPlayedDate } } : item);
  });
  authed.get("/Items/:id/Similar", (c) => c.json(list([items[IDS.streamFilm]])));
  authed.get("/Shows/:id/Seasons", (c) => c.json(list([seen(season)])));
  authed.get("/Shows/:id/Episodes", (c) => {
    const more = state.library.filter((x) => x.Type === "Episode" && x.SeriesId === c.req.param("id"));
    const all = [episode, ...more].map(seen);
    const from = c.req.query("StartItemId");
    const at = from ? all.findIndex((x) => String(x.Id) === from) : 0;
    // nothing at all when the series has no such episode
    return c.json(list(at < 0 ? [] : all.slice(at, at + Number(c.req.query("Limit") ?? 1000))));
  });

  /** A version that is not in the title's list (any more): Jellyfin 12.2 has an error for it, not a 404. */
  const unknown = (id: string | null | undefined) =>
    Boolean(id && state.versions && !state.versions.some((v) => v.Id === id));

  authed.post("/Items/:id/PlaybackInfo", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json();
    state.playbackBodies.push(body);
    if (state.hang) await state.hang;
    const token = tokenOf(c.req.raw.headers) ?? "";
    const playSessionId = "c".repeat(32);
    if (id === IDS.streamFilm && unknown(body.MediaSourceId)) return c.json({ MediaSources: [], PlaySessionId: null });
    if (body.DeviceProfile?.Name === "Loge download") {
      const source = { ...(id === IDS.streamFilm ? streamSource : localSource), ...state.source };
      const TranscodingUrl = `/videos/${id}/master.m3u8?DeviceId=dev&MediaSourceId=${source.Id}&VideoCodec=h264&VideoBitrate=1&ApiKey=${token}`;
      return c.json({ MediaSources: [{ ...source, TranscodingUrl }], PlaySessionId: hex(0xd000 + nextPlay++) });
    }
    if (id === IDS.film)
      return c.json({ MediaSources: [{ ...localSource, ...state.source }], PlaySessionId: playSessionId });
    if (id === IDS.streamFilm) {
      return c.json({
        MediaSources: [
          {
            ...streamSource,
            MediaStreams: [
              { Type: "Video", Index: 0, Codec: "hevc", Width: 3840, Height: 2160, VideoRangeType: "DOVI" },
              { Type: "Audio", Index: 1, Codec: "eac3", Language: "eng", Channels: 6, IsDefault: true },
            ],
            ...state.source,
            SupportsDirectPlay: false,
            TranscodingUrl: state.copied
              ? `/videos/${id}/master.m3u8?DeviceId=dev&MediaSourceId=${IDS.streamSource}&PlaySessionId=${playSessionId}&VideoCodec=hevc&TranscodeReasons=AudioCodecNotSupported&ApiKey=${token}`
              : transcodingUrl(id, token),
            TranscodingSubProtocol: "hls",
          },
        ],
        PlaySessionId: playSessionId,
      });
    }
    const { MediaSources = [] } = [...state.catalogue, ...state.library].find((x) => x.Id === id) ?? {};
    return c.json({ MediaSources, PlaySessionId: playSessionId });
  });

  for (const p of ["/Sessions/Playing", "/Sessions/Playing/Progress", "/Sessions/Playing/Stopped"]) {
    authed.post(p, (c) => c.body(null, 204));
  }
  authed.delete("/Videos/ActiveEncodings", (c) => {
    state.encoders.delete(new URL(c.req.url).searchParams.get("deviceId") ?? "");
    return c.body(null, 204);
  });
  // Shaped like Jellyfin 12.2's answer: PlayState has no PlaySessionId, only MediaSourceId and PlayMethod; the session
  // is known by its device and the item it plays. `deviceId` filters as in Jellyfin.
  authed.get("/Sessions", (c) => {
    const device = new URL(c.req.url).searchParams.get("deviceId");
    if (state.reached) {
      const CompletionPercentage = state.reached();
      return c.json([{ DeviceId: device, TranscodingInfo: { Framerate: 5, CompletionPercentage } }]);
    }
    const all = [
      {
        DeviceId: device ?? "player-device",
        NowPlayingItem: { Id: IDS.film, Name: "Invented Film" },
        PlayState: { MediaSourceId: IDS.source, PlayMethod: "Transcode" },
        TranscodingInfo: { Framerate: 48, IsVideoDirect: false, HardwareAccelerationType: "vaapi" },
      },
      {
        DeviceId: "another-device-0001",
        NowPlayingItem: { Id: IDS.streamFilm, Name: "Streamed Film" },
        PlayState: { MediaSourceId: IDS.streamSource, PlayMethod: "Transcode" },
        TranscodingInfo: { Framerate: 12, IsVideoDirect: true, HardwareAccelerationType: "none" },
      },
    ];
    return c.json(device ? all.filter((x) => x.DeviceId === device) : all);
  });
  authed.post("/UserFavoriteItems/:id", (c) => {
    state.favorite.add(c.req.param("id"));
    return c.json({ IsFavorite: true });
  });
  authed.delete("/UserFavoriteItems/:id", (c) => {
    state.favorite.delete(c.req.param("id"));
    return c.json({ IsFavorite: false });
  });

  const mark = (id: string, on: boolean) => {
    const tree = [IDS.series, IDS.season, IDS.episode] as string[];
    // the invented series has one season with one episode: all of them say the same
    for (const x of tree.includes(id) ? tree : [id]) state.marked.set(x, on);
    return { Played: on };
  };
  authed.post("/UserPlayedItems/:id", (c) => c.json(mark(c.req.param("id"), true)));
  authed.delete("/UserPlayedItems/:id", (c) => c.json(mark(c.req.param("id"), false)));

  // Media paths: Jellyfin checks nothing on images, static streams and subtitles (spike 3); HLS needs a token.
  const media = new Hono();
  media.get("/Items/:id/Images/:type", (c) =>
    c.body("JPEGDATA", 200, { "Content-Type": "image/jpeg", ETag: '"img1"' }),
  );
  media.get("/Videos/:id/:file{stream(\\.[a-z0-9]+)?}", (c) => {
    if (state.original.status) return c.body(null, state.original.status as 404);
    if (unknown(c.req.query("mediaSourceId"))) return c.body(null, 500);
    const data = state.original.data ?? "0123456789".repeat(10);
    if (state.original.date) c.header("Last-Modified", state.original.date);
    const range = c.req.header("range");
    const q = new URL(c.req.url).searchParams;
    // a film that never ends, as long as somebody is there to take it
    if (q.get("endless") === "1") {
      const signal = c.req.raw.signal;
      const body = new ReadableStream<Uint8Array>({
        start(ctl) {
          ctl.enqueue(new TextEncoder().encode(data));
          signal.addEventListener("abort", () => ctl.error(signal.reason));
        },
      });
      return c.body(body, 200, { "Content-Type": "video/x-matroska" });
    }
    const odd = q.get("odd") === "1";
    const type = odd ? "text/html" : "video/x-matroska";
    // What Node's fetch hands over from a server that compressed anyway: the body decoded, the headers as sent.
    if (q.get("enc") === "1") {
      return c.body(data, 200, { "Content-Type": type, "Content-Encoding": "gzip", "Content-Length": "37" });
    }
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = Number(m?.[1] ?? 0) + (state.original.shift ?? 0);
      const end = m?.[2] ? Number(m[2]) : data.length - 1;
      return c.body(data.slice(start, end + 1), 206, {
        "Content-Type": type,
        "Content-Range": `bytes ${start}-${end}/${data.length}`,
        "Accept-Ranges": "bytes",
        "Set-Cookie": "jellyfin=1",
        "X-Internal": "1",
      });
    }
    return c.body(data, 200, { "Content-Type": type, "Accept-Ranges": "bytes" });
  });
  media.get("/videos/:id/master.m3u8", (c) => {
    if (!user(c)) return c.body(null, 401);
    // A playlist far too big, sent chunked (no Content-Length to check first).
    const big = Number(new URL(c.req.url).searchParams.get("big") ?? "0");
    if (big > 0) {
      const line = `${"#EXT-X-COMMENT:".padEnd(1023, "x")}\n`;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(ctl) {
          if (sent >= big) return ctl.close();
          sent += line.length;
          ctl.enqueue(new TextEncoder().encode(line));
        },
      });
      return c.body(body, 200, { "Content-Type": "application/vnd.apple.mpegurl" });
    }
    const token = tokenOf(c.req.raw.headers);
    const own = state.copied ? `&PlaySessionId=${new URL(c.req.url).searchParams.get("PlaySessionId")}` : "";
    return c.body(
      `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6192000\nmain.m3u8?DeviceId=dev&MediaSourceId=${IDS.streamSource}${own}&ApiKey=${token}&VideoCodec=h264\n`,
      200,
      { "Content-Type": "application/vnd.apple.mpegurl" },
    );
  });
  media.get("/videos/:id/main.m3u8", (c) => {
    const token = tokenOf(c.req.raw.headers);
    if (!user(c)) return c.body(null, 401);
    // like Jellyfin: every line carries the playlist's own query
    const q = new URL(c.req.url).searchParams;
    const version = q.get("MediaSourceId");
    const device = q.get("DeviceId") ?? "";
    if (device.startsWith("loge-download-")) {
      const uri = (n: number) => `hls1/main/${n}.mp4?DeviceId=${device}&ApiKey=${token}`;
      const list = Array.from({ length: state.pieces }, (_, n) => `#EXTINF:3.0,\n${uri(n)}\n`).join("");
      return c.body(`#EXTM3U\n#EXT-X-MAP:URI="${uri(-1)}"\n${list}#EXT-X-ENDLIST\n`);
    }
    if (state.copied) {
      const uri = (n: number) =>
        `hls1/main/${n}.mp4?DeviceId=${device}&PlaySessionId=${q.get("PlaySessionId")}&ApiKey=${token}`;
      const count = Math.ceil(state.copied.seconds / 6);
      const list = Array.from({ length: count }, (_, n) => `#EXTINF:6.000000, nodesc\n${uri(n)}\n`).join("");
      return c.body(`#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MAP:URI="${uri(-1)}"\n${list}#EXT-X-ENDLIST\n`);
    }
    const own = `${version ? `MediaSourceId=${version}&` : ""}ApiKey=${token}`;
    return c.body(
      `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MAP:URI="hls1/main/-1.mp4?${own}&x=1"\n#EXTINF:6.0,\nhls1/main/0.mp4?${own}&runtimeTicks=0\n#EXT-X-ENDLIST\n`,
      200,
      { "Content-Type": "application/x-mpegURL" },
    );
  });
  media.get("/videos/:id/hls1/:p/:seg", async (c) => {
    const device = new URL(c.req.url).searchParams.get("DeviceId") ?? "";
    if (!device.startsWith("loge-download-")) {
      await state.piece;
      if (state.copied) {
        const n = Number.parseInt(c.req.param("seg"), 10);
        const session = new URL(c.req.url).searchParams.get("PlaySessionId") ?? "";
        const refused = await state.onPiece?.(n);
        if (refused) return c.body(null, refused as 500);
        const bytes = new Uint8Array(n < 0 ? initSegment() : piece(1, beginOf(n, session)));
        if (!state.stalls) return c.body(bytes);
        return c.body(new ReadableStream({ start: (ctl) => ctl.enqueue(bytes.slice(0, 20)) }));
      }
      return c.body("SEGMENT", 200, { "Content-Type": "video/mp4" });
    }
    if (!user(c)) return c.body(null, 401);
    const n = Number.parseInt(c.req.param("seg"), 10);
    if (n < 0 && state.noInit) return c.body(null, 500);
    if (n < 0) return c.body(new Uint8Array(initSegment(state.encoding)));
    state.encoders.set(device, c.req.param("id"));
    state.mostEncoders = Math.max(state.mostEncoders, state.encoders.size);
    const refused = await state.onPiece?.(n);
    if (refused) return c.body(null, refused as 500);
    state.given.push(n);
    return c.body(new Uint8Array(piece(n, state.seconds / state.pieces)));
  });
  media.get("/Videos/:id/:source/Subtitles/:n/Stream.vtt", (c) =>
    state.noSubtitles || unknown(c.req.param("source"))
      ? c.body(null, 500)
      : c.body("WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n", 200, { "Content-Type": "text/vtt" }),
  );

  app.route("/", media);
  app.route("/", authed);

  return {
    app,
    calls,
    tokens,
    state,
    setDown: (v: boolean) => {
      down = v;
    },
    fetch: (input: string | URL | Request, init?: RequestInit) => app.fetch(new Request(input, init)),
  };
}

// ---------------------------------------------------------------- a player wired to the fakes

export const TOKEN = "t".repeat(40);
export const ORIGIN = "http://player.test";

export function testSettings(over: Partial<PlayerSettings> = {}): PlayerSettings {
  return {
    version: 1,
    release: "0.3.0-test",
    session: { secret: "s".repeat(48) },
    jellyfin: { url: "http://jellyfin.test/" },
    seerr: { url: "http://seerr.test", apiKey: "seerr-api-key-0000" },
    catalog: null,
    trustedProxies: [],
    allowedHosts: [],
    cookies: { secure: "auto" },
    hsts: true,
    features: ["films", "series", "streaming", "requests", "keep"],
    nav: [],
    language: { audio: ["original", "en"], ui: "en", country: "US" },
    requests: { newRequesters: "import" },
    profiles: [],
    awayAddresses: [],
    openProfiles: "home",
    hiddenIsHome: false,
    loge: null,
    downloads: { maxBytes: 20_000_000_000 },
    panelUrl: "http://panel.test/",
    addresses: [],
    ...over,
  };
}

export interface ReqOptions {
  peer?: string;
  /** raw request target as Node would see it (`incoming.url`) */
  rawUrl?: string;
}

export function harness(
  over: Partial<PlayerSettings> | null = {},
  opts: {
    resolve?: (h: string) => Promise<string[]>;
    ownNetworks?: string[];
    failureDelayMs?: number;
    mediaPatienceMs?: number;
    /** free bytes on the disk for downloads (default: plenty) */
    free?: () => number;
    /** answers at http://loge-panel.test, the address in `loge.url` */
    panel?: (req: Request) => Response | Promise<Response>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "loge-player-"));
  const jf = fakeJellyfin();
  const seerr = fakeSeerr();
  const catalogue = fakeCatalogue();
  let t = 1_800_000_000_000;
  const tmdbCalls: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    req.signal.throwIfAborted();
    const host = new URL(req.url).host;
    if (host === "jellyfin.test") {
      // the caller hears of its own "never mind" at once, as from the network
      const aborted = new Promise<never>((_, no) => {
        req.signal.addEventListener("abort", () => no(req.signal.reason), { once: true });
      });
      return Promise.race([jf.app.fetch(req), aborted]);
    }
    if (host === "aiostreams.test") return catalogue.app.fetch(req);
    if (host === "seerr.test") return seerr.app.fetch(req);
    if (host === "loge-panel.test" && opts.panel) return opts.panel(req);
    if (host === "image.tmdb.org") {
      tmdbCalls.push(req.url);
      return new Response("PNGDATA", { headers: { "Content-Type": "image/png" } });
    }
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const lines: string[] = [];
  const boot = () =>
    createPlayer({
      dataDir: dir,
      token: TOKEN,
      dist: join(dir, "no-dist"),
      fetch: fetchFn,
      now: () => t,
      failureDelayMs: opts.failureDelayMs ?? 0,
      ...(opts.mediaPatienceMs ? { mediaPatienceMs: opts.mediaPatienceMs } : {}),
      ownNetworks: () => (opts.ownNetworks ?? []).map(parseCidr).filter((r) => r !== null),
      logSink: (line) => lines.push(line),
      freeBytes: async () => opts.free?.() ?? 1e12,
      ...(opts.resolve ? { resolve: opts.resolve } : {}),
    });
  let player = boot();
  if (over !== null) player.settings.save(testSettings(over));

  const request = (path: string, init: RequestInit = {}, o: ReqOptions = {}) => {
    const env = {
      incoming: { socket: { remoteAddress: o.peer ?? "192.0.2.10" }, ...(o.rawUrl ? { url: o.rawUrl } : {}) },
    };
    const url = path.startsWith("http") ? path : `${ORIGIN}${path}`;
    return player.app.request(url, init, env);
  };

  /** A same-origin JSON write as the SPA sends it. */
  const post = (path: string, body: unknown, cookie = "", extra: Record<string, string> = {}, o: ReqOptions = {}) =>
    request(
      path,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: ORIGIN,
          ...(cookie ? { Cookie: cookie } : {}),
          ...extra,
        },
        body: JSON.stringify(body),
      },
      o,
    );

  const login = async (name: keyof typeof USERS = "ada", o: ReqOptions = {}) => {
    const u = USERS[name];
    const res = await post("/api/auth/login", { username: u.name, password: u.password }, "", {}, o);
    if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
    return cookieFrom(res);
  };

  const get = (path: string, cookie = "", o: ReqOptions = {}) =>
    request(path, { headers: cookie ? { Cookie: cookie } : {} }, o);

  return {
    dir,
    jf,
    seerr,
    catalogue,
    get player() {
      return player;
    },
    /** The process ends and starts again: what it only had in memory is gone. */
    restart: async () => {
      await player.services.downloads.close();
      player = boot();
    },
    log: { lines },
    tmdbCalls,
    request,
    post,
    get,
    login,
    internal: (path: string, init: RequestInit = {}) => player.internal.request(`http://127.0.0.1:8091${path}`, init),
    advance: (ms: number) => {
      t += ms;
    },
    now: () => t,
  };
}

/** `name=value` of the first cookie the answer sets (for the next request's `Cookie`). */
export function cookieFrom(res: Response): string {
  const set = res.headers.getSetCookie()[0] ?? "";
  return set.split(";")[0] ?? "";
}
