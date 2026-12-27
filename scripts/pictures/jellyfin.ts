// A small stand-in for Jellyfin with the invented titles from art.ts: what the player asks for on the pages in the
// README's pictures, and nothing more. The tests' fake (test/fakes/jellyfin.ts) is about odd answers; this one is about looks.
import { Hono } from "hono";
import { TITLES, type Title } from "./art.ts";

export const LOGIN = { username: "dora", password: "made-up-for-pictures" };
const USER = "d".repeat(32);
const hex = (n: number) => n.toString(16).padStart(32, "0");
const TICKS = 600_000_000; // a minute

export const idOf = (t: Title): string => hex(0x1000 + TITLES.indexOf(t));
const episodeId = (t: Title, n: number) => hex(0x2000 + TITLES.indexOf(t) * 0x10 + n);
const EPISODES = [
  "Pilot light",
  "The wrong map",
  "Cold start",
  "Two sets of tracks",
  "What the snow keeps",
  "Home time",
];

export type Drawn = { title: Title; variant: number };
/** Whose picture an id is: a title, or a still of one of its episodes. */
function drawnFor(id: string): Drawn | undefined {
  const n = Number.parseInt(id, 16);
  const title = n >= 0x2000 ? TITLES[(n - 0x2000) >> 4] : TITLES[n - 0x1000];
  return title && { title, variant: n >= 0x2000 ? n & 0xf : 0 };
}

const source = (t: Title, id: string, height: number, gb: number) => ({
  Id: id,
  Name: `${t.name} ${height}p`,
  Protocol: "File",
  Container: "webm",
  Size: gb * 1e9,
  Bitrate: 6_000_000,
  RunTimeTicks: t.minutes * TICKS,
  SupportsDirectPlay: true,
  SupportsDirectStream: true,
  DefaultAudioStreamIndex: 1,
  MediaStreams: [
    { Type: "Video", Index: 0, Codec: "vp8", Width: (height * 16) / 9, Height: height, VideoRangeType: "SDR" },
    { Type: "Audio", Index: 1, Codec: "opus", Language: "eng", Channels: 2, IsDefault: true },
    { Type: "Audio", Index: 2, Codec: "opus", Language: "ger", Channels: 2 },
    { Type: "Subtitle", Index: 3, Codec: "subrip", Language: "eng", IsTextSubtitleStream: true },
  ],
});

const dto = (t: Title) => ({
  Id: idOf(t),
  Name: t.name,
  Type: t.kind,
  LocationType: "FileSystem",
  ProductionYear: t.year,
  Overview: t.overview,
  Genres: t.genres,
  RunTimeTicks: t.minutes * TICKS,
  CommunityRating: t.rating,
  ImageTags: { Primary: "poster" },
  BackdropImageTags: ["backdrop"],
  UserData: {
    PlayedPercentage: t.progress ?? 0,
    PlaybackPositionTicks: Math.round(((t.progress ?? 0) / 100) * t.minutes * TICKS),
    Played: false,
    IsFavorite: t.scene === "moons",
  },
  ...(t.kind === "Movie" ? { MediaSources: [source(t, hex(0x3000 + TITLES.indexOf(t)), 1080, 6.4)] } : {}),
});

const episode = (t: Title, n: number) => ({
  ...dto(t),
  Id: episodeId(t, n),
  Name: EPISODES[n - 1],
  Type: "Episode",
  SeriesId: idOf(t),
  SeriesName: t.name,
  SeriesPrimaryImageTag: "poster",
  ParentIndexNumber: 1,
  IndexNumber: n,
  ImageTags: { Primary: "still" },
  ParentBackdropItemId: idOf(t),
  ParentBackdropImageTags: ["backdrop"],
  BackdropImageTags: [],
  UserData: { Played: n < 3, PlayedPercentage: 0, PlaybackPositionTicks: 0 },
  MediaSources: [source(t, hex(0x4000 + TITLES.indexOf(t) * 0x10 + n), 1080, 2.1)],
});

const list = (xs: unknown[]) => ({ Items: xs, TotalRecordCount: xs.length, StartIndex: 0 });
const films = TITLES.filter((t) => t.kind === "Movie");
const series = TITLES.filter((t) => t.kind === "Series");

export function pictureJellyfin(image: (d: Drawn, poster: boolean) => Uint8Array<ArrayBuffer>) {
  const app = new Hono();
  const user = { Id: USER, Name: LOGIN.username, Policy: { IsAdministrator: false, IsDisabled: false } };
  app.post("/Users/AuthenticateByName", (c) => c.json({ User: user, AccessToken: "t".repeat(32), ServerId: "f" }));
  app.get("/Users/Me", (c) => c.json(user));
  app.get("/System/Info/Public", (c) => c.json({ Version: "12.2.0", ServerName: "pictures", Id: "f".repeat(32) }));
  app.get("/UserItems/Resume", (c) => c.json(list(films.filter((t) => t.progress).map(dto))));
  app.get("/Shows/NextUp", (c) => c.json(list(series.map((t, i) => episode(t, 3 - (i % 2))))));
  app.get("/Shows/:id/Seasons", (c) => c.json(list([{ Id: hex(0x5000), Name: "Season 1", IndexNumber: 1 }])));
  app.get("/Shows/:id/Episodes", (c) => {
    const t = series.find((x) => idOf(x) === c.req.param("id"));
    return c.json(list(t ? EPISODES.map((_, i) => episode(t, i + 1)) : []));
  });
  app.get("/Items/Latest", (c) => c.json(films.filter((t) => !t.progress).map(dto)));
  app.get("/Items", (c) => {
    const types = c.req.query("IncludeItemTypes") ?? "";
    if (c.req.query("SortBy") === "DatePlayed") return c.json(list([]));
    return c.json(list(TITLES.filter((t) => types.split(",").includes(t.kind)).map(dto)));
  });
  app.get("/Items/:id/Similar", (c) => c.json(list([])));
  app.get("/Items/:id/Images/:type", (c) => {
    const d = drawnFor(c.req.param("id"));
    if (!d) return c.body(null, 404);
    return c.body(image(d, c.req.param("type") === "Primary" && d.variant === 0), 200, {
      "Content-Type": "image/jpeg",
    });
  });
  const find = (id: string) => {
    const d = drawnFor(id);
    return d && (d.variant ? episode(d.title, d.variant) : dto(d.title));
  };
  app.get("/Items/:id", (c) => {
    const item = find(c.req.param("id"));
    return item ? c.json(item) : c.body(null, 404);
  });
  app.post("/Items/:id/PlaybackInfo", (c) => {
    const item = find(c.req.param("id")) as { MediaSources?: unknown[] } | undefined;
    return c.json({ MediaSources: item?.MediaSources ?? [], PlaySessionId: "c".repeat(32) });
  });
  app.get("/Sessions", (c) => c.json([]));
  app.all("*", (c) => c.body(null, c.req.method === "GET" ? 404 : 204));
  return app;
}
