// Jellyfin's BaseItemDto → the player's small objects (contracts.ts). Only the fields named in these schemas survive
// the parse, so `MediaSource.Path` (a file path on the server) never reaches the browser: only whether it is a stream's
// is kept, and image addresses are rebuilt as relative `/jf/…` paths instead of being taken from Jellyfin.
import { z } from "zod";
import type { ItemKind, MediaCard, Person, Track, Version } from "./contracts.ts";
import { MEDIA_PREFIX } from "./contracts.ts";
import { unsureFilm } from "./film-match.ts";
import { plainId } from "./jellyfin.ts";
import { toIso1 } from "./languages.ts";
import { isoFromName, parseStreamName } from "./stream-names.ts";
import { spokenLanguages } from "./track-choice.ts";

const Str = z.string().nullish();
const Num = z.number().nullish();

const MediaStreamSchema = z.object({
  Type: Str,
  Index: z.number().int(),
  Codec: Str,
  Language: Str,
  Title: Str,
  Channels: Num,
  IsDefault: z.boolean().nullish(),
  IsForced: z.boolean().nullish(),
  IsTextSubtitleStream: z.boolean().nullish(),
  Height: Num,
  Width: Num,
  VideoRangeType: Str,
  RealFrameRate: Num,
  AverageFrameRate: Num,
});
type MediaStream = z.infer<typeof MediaStreamSchema>;

/** What Gelato writes in place of a stream's address, for everybody. */
const STREAM_PATH = "/stub";

export const MediaSourceSchema = z.object({
  Id: z.string(),
  /** a file's path stays out */
  Path: Str.transform((p) => (p === STREAM_PATH ? p : null)).optional(),
  /** Gelato: the id of the stream's own row; stays on the server */
  ETag: Str,
  Name: Str,
  Protocol: Str,
  IsRemote: z.boolean().nullish(),
  Size: Num,
  Container: Str,
  RunTimeTicks: Num,
  Bitrate: Num,
  MediaStreams: z.array(MediaStreamSchema).nullish(),
  SupportsDirectPlay: z.boolean().nullish(),
  SupportsDirectStream: z.boolean().nullish(),
  TranscodingUrl: Str,
  TranscodingSubProtocol: Str,
  TranscodeReasons: z.union([z.array(z.string()), z.string()]).nullish(),
  DefaultAudioStreamIndex: Num,
  DefaultSubtitleStreamIndex: Num,
});
export type MediaSource = z.infer<typeof MediaSourceSchema>;

const PersonDtoSchema = z.object({ Id: z.string(), Name: Str, Role: Str, Type: Str, PrimaryImageTag: Str });

export const DtoSchema = z.object({
  Id: z.string(),
  Name: Str,
  OriginalTitle: Str,
  OriginalLanguage: Str,
  Type: Str,
  ProductionYear: Num,
  Overview: Str,
  Taglines: z.array(z.string()).nullish(),
  Genres: z.array(z.string()).nullish(),
  RunTimeTicks: Num,
  CommunityRating: Num,
  OfficialRating: Str,
  LocationType: Str,
  SeriesId: Str,
  SeriesName: Str,
  SeriesPrimaryImageTag: Str,
  IndexNumber: Num,
  ParentIndexNumber: Num,
  ImageTags: z.record(z.string(), z.string()).nullish(),
  BackdropImageTags: z.array(z.string()).nullish(),
  ParentBackdropItemId: Str,
  ParentBackdropImageTags: z.array(z.string()).nullish(),
  ParentThumbItemId: Str,
  ParentThumbImageTag: Str,
  ParentLogoItemId: Str,
  ParentLogoImageTag: Str,
  ProviderIds: z.record(z.string(), z.string().nullable()).nullish(),
  RecursiveItemCount: Num,
  /** of a person: birth, death and birthplace */
  PremiereDate: Str,
  EndDate: Str,
  ProductionLocations: z.array(z.string()).nullish(),
  UserData: z
    .object({
      PlayedPercentage: Num,
      PlaybackPositionTicks: Num,
      Played: z.boolean().nullish(),
      IsFavorite: z.boolean().nullish(),
      LastPlayedDate: Str,
    })
    .nullish(),
  People: z.array(PersonDtoSchema).nullish(),
  MediaSources: z.array(MediaSourceSchema).nullish(),
});
export type Dto = z.infer<typeof DtoSchema>;

export const QueryResultSchema = z.object({
  Items: z.array(DtoSchema),
  TotalRecordCount: z.number().int().nullish(),
  StartIndex: z.number().int().nullish(),
});

/** Lists come either as `{Items: […]}` or as a bare array (`/Items/Latest`). */
export function parseItems(raw: unknown): Dto[] {
  if (Array.isArray(raw)) return z.array(DtoSchema).parse(raw);
  return QueryResultSchema.parse(raw).Items;
}

export const PlaybackInfoSchema = z.object({
  MediaSources: z.array(MediaSourceSchema),
  PlaySessionId: Str,
  ErrorCode: Str,
});

const KINDS = new Set<string>(["Movie", "Series", "Episode"]);
export const isKind = (type: string | null | undefined): type is ItemKind => KINDS.has(type ?? "");

const HEX_ID = /^[0-9a-f]{32}$/;
const IMAGE_TAG = /^[A-Za-z0-9_-]{1,128}$/;

/** A relative image address, or null when the id or tag is not one the pass-through would accept. */
export function imageUrl(itemId: string | null | undefined, type: string, tag: string | null | undefined) {
  if (!itemId || !tag) return null;
  const id = plainId(itemId);
  if (!HEX_ID.test(id) || !IMAGE_TAG.test(tag)) return null;
  return `${MEDIA_PREFIX}/Items/${id}/Images/${type}?tag=${encodeURIComponent(tag)}`;
}

/** A Gelato catalogue item: Jellyfin knows it, but there is no file on disk. */
export const isStreamOnly = (d: Pick<Dto, "LocationType">): boolean => d.LocationType === "Remote";

export function toCard(d: Dto, withOverview = false): MediaCard {
  const kind = isKind(d.Type) ? d.Type : "Movie";
  const tags = d.ImageTags ?? {};
  const episode = kind === "Episode";
  const pct = d.UserData?.PlayedPercentage;
  return {
    id: plainId(d.Id),
    kind,
    name: d.Name ?? "",
    year: d.ProductionYear ?? null,
    seriesId: d.SeriesId ? plainId(d.SeriesId) : null,
    seriesName: d.SeriesName ?? null,
    season: episode ? (d.ParentIndexNumber ?? null) : null,
    episode: episode ? (d.IndexNumber ?? null) : null,
    poster: episode
      ? imageUrl(d.SeriesId, "Primary", d.SeriesPrimaryImageTag)
      : imageUrl(d.Id, "Primary", tags.Primary),
    backdrop:
      imageUrl(d.Id, "Backdrop", d.BackdropImageTags?.[0]) ??
      imageUrl(d.ParentBackdropItemId, "Backdrop", d.ParentBackdropImageTags?.[0]),
    thumb: episode
      ? imageUrl(d.Id, "Primary", tags.Primary)
      : (imageUrl(d.Id, "Thumb", tags.Thumb) ?? imageUrl(d.ParentThumbItemId, "Thumb", d.ParentThumbImageTag)),
    logo: imageUrl(d.Id, "Logo", tags.Logo) ?? imageUrl(d.ParentLogoItemId, "Logo", d.ParentLogoImageTag),
    progress: pct != null && pct > 0 ? Math.min(1, pct / 100) : null,
    played: d.UserData?.Played === true,
    favorite: d.UserData?.IsFavorite === true,
    runtimeMin: d.RunTimeTicks ? Math.round(d.RunTimeTicks / 600_000_000) : null,
    rating: d.CommunityRating != null ? Math.round(d.CommunityRating * 10) / 10 : null,
    officialRating: d.OfficialRating ?? null,
    genres: d.Genres ?? [],
    streamOnly: isStreamOnly(d),
    overview: withOverview ? (d.Overview ?? null) : null,
  };
}

/**
 * The episode after `id` in a series' list, which begins with it. Left out: what is not there or not out yet, the same
 * episode as another file, and specials between two episodes. After a special comes the next one.
 */
export function episodeAfter(list: readonly Dto[], id: string, now: number): Dto | null {
  const at = list.findIndex((d) => plainId(d.Id) === id);
  const current = list[at];
  if (!current) return null;
  const special = current.ParentIndexNumber === 0;
  const same = (d: Dto) =>
    d.IndexNumber != null && d.IndexNumber === current.IndexNumber && d.ParentIndexNumber === current.ParentIndexNumber;
  return (
    list
      .slice(at + 1)
      .find(
        (d) =>
          d.LocationType !== "Virtual" &&
          (d.ParentIndexNumber === 0) === special &&
          !same(d) &&
          !(d.PremiereDate && Date.parse(d.PremiereDate) > now),
      ) ?? null
  );
}

/** A title Gelato streams next to a local copy appears twice; one card is kept (the one with more episodes). */
export function dedupeByProvider(items: Dto[]): Dto[] {
  const best = new Map<string, Dto>();
  const order: string[] = [];
  for (const d of items) {
    const ids = d.ProviderIds ?? {};
    const provider = ids.Tmdb
      ? `tmdb:${ids.Tmdb}`
      : ids.Tvdb
        ? `tvdb:${ids.Tvdb}`
        : ids.Imdb
          ? `imdb:${ids.Imdb}`
          : null;
    const key = provider ? `${d.Type}:${provider}` : `id:${d.Id}`;
    const prev = best.get(key);
    if (!prev) {
      order.push(key);
      best.set(key, d);
      continue;
    }
    const more = (d.RecursiveItemCount ?? 0) - (prev.RecursiveItemCount ?? 0);
    // More episodes wins; on a tie the local copy wins over the catalogue entry.
    if (more > 0 || (more === 0 && isStreamOnly(prev) && !isStreamOnly(d))) best.set(key, d);
  }
  return order.map((k) => best.get(k) as Dto);
}

// ---------------------------------------------------------------- people

const PERSON_KINDS: Record<string, Person["kind"]> = { Actor: "actor", Director: "director", Writer: "writer" };

export function toPeople(d: Dto, max = 20): Person[] {
  return (d.People ?? [])
    .filter((p) => p.Type === "Actor" || p.Type === "Director" || p.Type === "Writer")
    .slice(0, max)
    .map((p) => {
      const kind = PERSON_KINDS[p.Type ?? ""] ?? "other";
      return {
        id: plainId(p.Id),
        name: p.Name ?? "",
        role: kind === "actor" ? (p.Role ?? null) : (p.Type ?? null),
        kind,
        image: imageUrl(p.Id, "Primary", p.PrimaryImageTag),
      };
    });
}

// ---------------------------------------------------------------- versions and tracks

/**
 * A stream version (from the add-ons) or a file on disk. All of a Remote item's are streams. Next to a file of the user's
 * own only the path tells: Gelato gives its streams the protocol of a file.
 */
export function sourceOrigin(item: Pick<Dto, "LocationType">, s: MediaSource): "local" | "stream" {
  if (isStreamOnly(item)) return "stream";
  if (s.Path === STREAM_PATH || s.Protocol === "Http" || s.IsRemote === true) return "stream";
  return "local";
}

/** Per class the width of a 16:9 picture and its height, with room below for one that was cropped a little. */
const CLASSES = [
  [2160, 3200, 2100],
  [1440, 2200, 1400],
  [1080, 1800, 1040],
  [720, 1200, 700],
  [576, 900, 560],
] as const;

/**
 * The resolution a picture counts as. Its width decides for one wider than 16:9 (1920×800 is 1080p), its height for a
 * narrower one (1440×1080 is 1080p too). A film held upright counts like the same one lying down.
 */
export function resolutionClass(width: number, height = 0): number {
  const [long, short] = [Math.max(width, height), Math.min(width, height)];
  return CLASSES.find(([, w, h]) => long >= w || short >= h)?.[0] ?? 480;
}

function hdrOf(video: MediaStream | undefined): string | null {
  const range = video?.VideoRangeType ?? "";
  if (range.startsWith("DOVI")) return "DV";
  if (range === "HDR10Plus") return "HDR10+";
  if (range === "HDR10") return "HDR10";
  if (range && range !== "SDR" && range !== "Unknown") return "HDR";
  return null;
}

export function tracks(streams: MediaStream[] | null | undefined, type: "Audio" | "Subtitle"): Track[] {
  return (streams ?? [])
    .filter((m) => m.Type === type)
    .map((m) => ({
      index: m.Index,
      title: m.Title?.trim() || null,
      language: toIso1(m.Language),
      codec: m.Codec ?? null,
      channels: type === "Audio" && m.Channels ? Math.round(m.Channels) : null,
      isDefault: m.IsDefault === true,
      isForced: m.IsForced === true,
      isText: type === "Audio" ? true : m.IsTextSubtitleStream === true,
    }));
}

const unique = (xs: (string | null)[]): string[] => [...new Set(xs.filter((x): x is string => x !== null))];

/**
 * How long the file is, or null while nobody knows: a stream has the title's length until Jellyfin has looked into it.
 * Some add-ons say it in the name ("⏱️ 1h:41m:13s").
 */
export function fileRuntime(item: Pick<Dto, "LocationType" | "RunTimeTicks">, s: MediaSource): number | null {
  const ticks = s.RunTimeTicks ? Math.round(s.RunTimeTicks) : null;
  if (ticks && (ticks !== item.RunTimeTicks || sourceOrigin(item, s) === "local")) return ticks;
  const m = /⏱️ (?:(\d+)h:)?(\d+)m(?::(\d+)s)?/.exec(s.Name ?? "");
  return m ? (Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0)) * 10_000_000 : null;
}

/**
 * What a file needs on average, in bits/s, sound included; null when nobody knows. For a stream what its name says comes
 * first: until Jellyfin has looked into it, everything else is a guess.
 */
export function fileBitrate(item: Pick<Dto, "LocationType" | "RunTimeTicks">, s: MediaSource): number | null {
  const named = sourceOrigin(item, s) === "stream" ? parseStreamName(s.Name) : null;
  const bytes = s.Size && s.Size > 0 ? s.Size : (named?.sizeGb ?? 0) * 1e9;
  const seconds = (fileRuntime(item, s) ?? item.RunTimeTicks ?? 0) / 10_000_000;
  const average = bytes > 0 && seconds > 0 ? (bytes * 8) / seconds : null;
  const bps = named ? (named.bitrate ?? average ?? s.Bitrate) : (s.Bitrate ?? average);
  return bps && bps > 0 ? Math.round(bps) : null;
}

/** A file that may be another film (film-match.ts). */
export const isUnsure = (item: Dto, s: MediaSource): boolean =>
  item.Type === "Movie" && unsureFilm({ titles: [item.Name, item.OriginalTitle], year: item.ProductionYear }, s.Name);

export function toVersions(item: Dto): Version[] {
  // A title of the catalogue that no add-on has a stream for: Jellyfin still lists one source, the title itself, without
  // a name or tracks (seen on 12.2 with Gelato 0.26.27). It is no file.
  const sources = (item.MediaSources ?? []).filter((s) => s.Name || s.MediaStreams?.length);
  return sources.map((s) => {
    const origin = sourceOrigin(item, s);
    const parsed = parseStreamName(s.Name);
    const video = s.MediaStreams?.find((m) => m.Type === "Video");
    // For streams the name wins: their media info is a guess until Jellyfin has probed them.
    const fromVideo = video?.Width ? resolutionClass(video.Width, video.Height ?? 0) : (video?.Height ?? null);
    const height = origin === "stream" ? (parsed.height ?? fromVideo) : (fromVideo ?? parsed.height);
    const audio = tracks(s.MediaStreams, "Audio");
    const trackLangs = unique(audio.map((t) => t.language));
    return {
      id: s.Id,
      origin,
      name: parsed.name,
      height: height ?? null,
      hdr: origin === "stream" ? (parsed.hdr ?? hdrOf(video)) : hdrOf(video),
      videoCodec: video?.Codec ?? null,
      sizeGb: s.Size ? Math.round((s.Size / 1e9) * 10) / 10 : parsed.sizeGb,
      audio,
      subtitles: tracks(s.MediaStreams, "Subtitle"),
      languages: trackLangs.length > 0 ? trackLangs : origin === "stream" ? parsed.languages : [],
      unsure: isUnsure(item, s),
      runtimeTicks: fileRuntime(item, s),
      bitrate: fileBitrate(item, s),
      ready: origin === "stream" ? parsed.ready : null,
    };
  });
}

/**
 * Jellyfin's `OriginalLanguage` as two letters: from TMDB a code (`cn` for Cantonese, `xx` for no language), from OMDb
 * an English name, typed in by hand also three letters or a list.
 */
function namedLanguage(value: string | null | undefined): string | null {
  const first = value?.split(",")[0]?.trim().toLowerCase();
  if (!first || first === "xx") return null;
  return first === "cn" ? "zh" : (toIso1(first) ?? isoFromName(first));
}

/**
 * What "original" means in the preferences: the title's own language as Jellyfin names it (from version 12 on; for an
 * episode see `withSeriesLanguage`). Where it names none, or none of the library's files speaks it, the language of the
 * first file's default track, or of its first track when none is flagged. Never `DefaultAudioStreamIndex`: Jellyfin
 * sets that from the audio this user picked last, so "original" would follow their last choice.
 */
export function originalLanguage(item: Dto): string | null {
  const named = namedLanguage(item.OriginalLanguage);
  const files = (item.MediaSources ?? []).filter((s) => sourceOrigin(item, s) === "local");
  const spoken = files.flatMap((s) => spokenLanguages(tracks(s.MediaStreams, "Audio")));
  if (named && (spoken.length === 0 || spoken.includes(named))) return named;
  for (const s of files) {
    const audio = tracks(s.MediaStreams, "Audio");
    const lang = (audio.find((t) => t.isDefault) ?? audio[0])?.language;
    if (lang) return lang;
  }
  return named;
}

export function tmdbIdOf(d: Dto): number | null {
  const raw = d.ProviderIds?.Tmdb;
  const n = raw ? Number(raw) : Number.NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ---------------------------------------------------------------- playback hints

const VIDEO_REASONS = new Set([
  "VideoCodecNotSupported",
  "VideoProfileNotSupported",
  "VideoLevelNotSupported",
  "VideoResolutionNotSupported",
  "VideoBitDepthNotSupported",
  "VideoFramerateNotSupported",
  "VideoRangeTypeNotSupported",
  "VideoBitrateNotSupported",
  // the file needs more than the cap: the picture is made smaller (12.2 never copies one above the asked bitrate)
  "ContainerBitrateExceedsLimit",
  "RefFramesNotSupported",
  "AnamorphicVideoNotSupported",
  "InterlacedVideoNotSupported",
  "SubtitleCodecNotSupported",
  "VideoCodecTagNotSupported",
]);

const queryOf = (url: string): URLSearchParams => new URLSearchParams(url.includes("?") ? url.split("?")[1] : "");

export function transcodeReasons(s: MediaSource): string[] {
  const own = Array.isArray(s.TranscodeReasons) ? s.TranscodeReasons : (s.TranscodeReasons ?? "").split(",");
  const fromUrl = (queryOf(s.TranscodingUrl ?? "").get("TranscodeReasons") ?? "").split(",");
  return [...new Set([...own, ...fromUrl].map((r) => r.trim()).filter(Boolean))];
}

/**
 * Whether Jellyfin re-encodes the picture, for the badge and the bitrate. A range-type reason is no encode when the
 * target allows that range (Dolby Vision copied from MKV into fMP4).
 */
export function videoTranscodeLikely(s: MediaSource): boolean {
  const params = queryOf(s.TranscodingUrl ?? "");
  const video = s.MediaStreams?.find((m) => m.Type === "Video");
  const allowed = (params.get(`${(video?.Codec ?? "").toLowerCase()}-rangetype`) ?? "").split(",");
  return transcodeReasons(s).some((r) => {
    if (!VIDEO_REASONS.has(r)) return false;
    return !(r === "VideoRangeTypeNotSupported" && video?.VideoRangeType && allowed.includes(video.VideoRangeType));
  });
}

/** Bits per second the client has to receive: the encode's target when Jellyfin transcodes, else the source's. */
export function streamBitrate(s: MediaSource, transcoding: boolean): number | null {
  if (transcoding && s.TranscodingUrl) {
    const params = queryOf(s.TranscodingUrl);
    const v = Number(params.get("VideoBitrate") ?? params.get("videoBitRate") ?? 0);
    const a = Number(params.get("AudioBitrate") ?? params.get("audioBitRate") ?? 0);
    if (v > 0) return v + Math.max(a, 0);
  }
  return s.Bitrate && s.Bitrate > 0 ? s.Bitrate : null;
}

export function sourceFps(s: MediaSource): number | null {
  const v = s.MediaStreams?.find((m) => m.Type === "Video");
  const fps = v?.RealFrameRate ?? v?.AverageFrameRate ?? null;
  return fps && fps > 1 && fps < 300 ? fps : null;
}
