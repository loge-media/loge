// What a title can be loaded as, and what the queue has to know to load it (docs/player.md §2.4.6). For somebody who asks,
// and again without them, for a version the debrid service did not have (§2.7j).
import { as, type Who, withSeriesLanguage } from "./as-user.ts";
import { filmOf, isLessThan } from "./clips.ts";
import type { DownloadChoice, DownloadOptions, ErrorCode, PlayerSettings, Track } from "./contracts.ts";
import { heightFor, QUALITY_STEPS } from "./device-profile.ts";
import type { Entry, NewDownload, Version } from "./downloads.ts";
import { plainId } from "./jellyfin.ts";
import {
  type Dto,
  DtoSchema,
  isKind,
  type MediaSource,
  originalLanguage,
  PlaybackInfoSchema,
  sourceOrigin,
  toCard,
  toVersions,
} from "./jellyfin-map.ts";
import { streamExt } from "./routes/media.ts";
import { isPlaceholder } from "./runtime.ts";
import type { Services } from "./services.ts";
import { authOf, type Session } from "./session.ts";
import { onlyFile, parseStreamName, sameFile } from "./stream-names.ts";
import { pickAudio, resolvePrefer, suggestSubtitle, withDeviceChoice } from "./track-choice.ts";

const SOURCE_ID = /^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELDS = "OriginalTitle,MediaSources,ProviderIds";
/** A file smaller than this is no film, but the address of one (`.strm`). */
const REAL_BYTES = 1_000_000;
/** The index of the file and the pieces' own headers. */
const OVERHEAD = 1.02;

/** Nothing above 1080p · 8: who wants that takes the original. */
export const STEPS = QUALITY_STEPS.filter((s) => s <= 8_000_000);

/** What a version can be loaded as. */
export function choicesOf(o: {
  height: number | null;
  bitrate: number | null;
  seconds: number;
  size: number | null;
  ext: string | null;
  convert: boolean;
}): DownloadChoice[] {
  const guess = o.bitrate && o.seconds ? Math.round((o.bitrate * o.seconds) / 8) : null;
  const original: DownloadChoice[] = o.ext
    ? [{ maxBitrate: null, height: o.height, bytes: o.size ?? guess, exact: o.size !== null, container: o.ext }]
    : [];
  if (!o.convert || !o.seconds) return original;
  const heightOf = (s: number) => (o.height ? Math.min(o.height, heightFor(s)) : heightFor(s));
  return [
    ...original,
    // one that is hardly smaller than the file is not worth the work; and of each picture only the smallest
    ...STEPS.filter((s) => o.bitrate === null || s < o.bitrate * 0.9)
      .filter((s, _, all) => !all.some((x) => x < s && heightOf(x) === heightOf(s)))
      .map((s) => ({
        maxBitrate: s,
        height: heightOf(s),
        bytes: Math.round(((s * o.seconds) / 8) * OVERHEAD),
        exact: false,
        container: "mp4",
      })),
  ];
}

export interface Look {
  item: Dto;
  src: MediaSource;
  options: DownloadOptions;
  /** whether this user may have it converted */
  convert: boolean;
}
export interface Refused {
  code: ErrorCode;
  detail?: string;
}
export interface Wish {
  itemId: string;
  mediaSourceId?: string | undefined;
  /** the version's name, for one that may have a new id by now */
  name?: string | null;
  /** the language of the sound; null = as the household has it */
  language: string | null;
  /** the service's clip was seen where Jellyfin remembers a film */
  doubt?: boolean;
}

/** The title, one version of it and what that can be loaded as; or why not. */
export async function look(s: Services, who: Who, settings: PlayerSettings, wish: Wish): Promise<Look | Refused> {
  const api = as(s, who);
  const { session } = who;
  const auth = authOf(session, who.ip);
  const [may, raw] = await Promise.all([
    s.jellyfin.mayDownload(auth),
    api.get(`/Items/${wish.itemId}`, { Fields: FIELDS }, 20_000),
  ]);
  if (!may.load) return { code: "forbidden", detail: "downloads" };
  const item = DtoSchema.parse(raw);
  if (item.Type !== "Movie" && item.Type !== "Episode") return { code: "not-found" };
  const sure = toVersions(item).filter((v) => !v.unsure);
  const films = sure.filter((v) => !isPlaceholder(v.runtimeTicks, item.RunTimeTicks, item.Type));
  const listed = item.MediaSources ?? [];
  const same = (id: string) => listed.find((x) => plainId(x.Id) === plainId(id));
  const renamed =
    wish.name && wish.mediaSourceId && !same(wish.mediaSourceId) ? sameFile(wish.name, listed)?.Id : undefined;
  const sourceId = renamed ?? wish.mediaSourceId ?? (films.find((v) => v.ready !== false) ?? films[0] ?? sure[0])?.id;
  if (!sourceId || !SOURCE_ID.test(sourceId)) return { code: wish.mediaSourceId ? "not-found" : "version-unavailable" };
  // Jellyfin looks into a stream now, if it has not yet: only then the tracks and the length are known. No subtitle
  // is asked for, so none is taken out of the file.
  const open = async (id: string) => {
    const info = PlaybackInfoSchema.parse(
      await s.jellyfin.call("POST", `/Items/${plainId(item.Id)}/PlaybackInfo`, auth, {
        query: { userId: session.userId },
        body: {
          UserId: session.userId,
          MediaSourceId: id,
          SubtitleStreamIndex: -1,
          DeviceProfile: { DirectPlayProfiles: [{ Type: "Video" }], TranscodingProfiles: [] },
          EnableDirectPlay: true,
          AutoOpenLiveStream: false,
        },
        timeoutMs: 60_000,
      }),
    );
    const named = info.MediaSources.find((m) => plainId(m.Id) === plainId(id));
    return info.ErrorCode || !named?.MediaStreams?.some((m) => m.Type === "Video") ? undefined : named;
  };
  const opened = await open(sourceId);
  if (!opened) return { code: "version-unavailable" };
  const named = await filmOf(s, who, item, opened, open, wish.doubt);
  if (named === "not-ready")
    return { item, src: opened, options: later(item, opened, may.convert), convert: may.convert };
  const src = { ...named, Size: (named.Size ?? 0) >= REAL_BYTES ? named.Size : null };
  const version = toVersions({ ...item, MediaSources: [src] })[0];
  if (!version) return { code: "version-unavailable" };
  const prefer = withDeviceChoice(settings.language.audio, wish.language);
  const original = originalLanguage({ ...(await withSeriesLanguage(api, item)), MediaSources: [src] });
  return {
    item,
    src,
    convert: may.convert,
    options: {
      mediaSourceId: version.id,
      choices: choicesOf({
        height: version.height,
        bitrate: version.bitrate,
        seconds: secondsOf(src.RunTimeTicks ?? item.RunTimeTicks),
        size: src.Size ?? null,
        ext: streamExt(src.Container),
        convert: may.convert,
      }),
      audio: version.audio,
      subtitles: version.subtitles,
      audioIndex: pickAudio(version.audio, resolvePrefer(prefer, original)),
      remote: version.origin === "stream",
      suggestedSubtitle: suggestSubtitle(version.subtitles, prefer),
    },
  };
}

const secondsOf = (ticks: number | null | undefined): number => (ticks ?? 0) / 10_000_000;

/** For a version that is not there yet: guesses from the stream's name and the title's length. The rest is the clip's. */
function later(item: Dto, src: MediaSource, convert: boolean): DownloadOptions {
  const name = parseStreamName(src.Name);
  const seconds = secondsOf(item.RunTimeTicks);
  const bitrate = name.bitrate ?? (name.sizeGb && seconds ? Math.round((name.sizeGb * 8e9) / seconds) : null);
  return {
    mediaSourceId: plainId(src.Id),
    choices: choicesOf({
      ...{ height: name.height, bitrate, seconds, size: null, convert },
      ext: /\.(mkv|mp4|avi|webm|ts)\b/i.exec(src.Name ?? "")?.[1]?.toLowerCase() ?? "mkv",
    }),
    ...{ audio: [], subtitles: [], audioIndex: null, suggestedSubtitle: null },
    remote: true,
    pending: true,
  };
}

export interface Tracks {
  maxBitrate: number | null;
  audioIndex: number | null;
  subtitleIndex: number;
  burnIn: boolean;
  audioLanguage?: string | null | undefined;
}

/** What the queue has to know. A track that is not there leaves the usual one, or no subtitle. */
export async function wanted(s: Services, who: Who, found: Look, r: Tracks): Promise<NewDownload | Refused> {
  const { item, options, src } = found;
  const itemId = plainId(item.Id);
  const original = r.maxBitrate === null;
  const pending = options.pending === true;
  const ticks = (pending ? null : src.RunTimeTicks) ?? item.RunTimeTicks ?? null;
  // Its size may have been a guess when it was asked for, and the file smaller than that.
  const choice = options.choices.find((x) => x.maxBitrate === r.maxBitrate) ?? {
    height: options.choices[0]?.height ?? null,
    bytes: Math.round((((r.maxBitrate ?? 0) * secondsOf(ticks)) / 8) * OVERHEAD),
    container: original ? (streamExt(src.Container) ?? "mkv") : "mp4",
  };
  const has = (tracks: Track[], index: number | null) => tracks.find((t) => t.index === index) ?? null;
  const track = has(options.audio, r.audioIndex) ?? has(options.audio, options.audioIndex);
  const subtitle = has(options.subtitles, r.subtitleIndex);
  const bytes =
    original && !pending
      ? await s.downloads.originalSize(who.session, who.ip, itemId, options.mediaSourceId, choice.container)
      : null;
  if (original && !pending && bytes === null) return { code: "version-unavailable" };
  // Jellyfin has seen the film there, but by now the service has thrown it away.
  if (options.remote && bytes !== null && isLessThan(bytes, src))
    return wanted(s, who, { ...found, options: later(item, src, found.convert) }, r);
  const card = toCard(item);
  return {
    item: {
      id: itemId,
      kind: isKind(item.Type) ? item.Type : "Movie",
      name: card.name,
      year: card.year,
      seriesName: card.seriesName,
      season: card.season,
      episode: card.episode,
      poster: card.poster,
      runtimeTicks: ticks,
    },
    sourceId: options.mediaSourceId,
    sourceName: src.Name ?? null,
    maxBitrate: r.maxBitrate,
    height: choice.height,
    audioIndex: original ? null : pending ? r.audioIndex : (track?.index ?? options.audioIndex),
    audio: original ? null : track,
    subtitle,
    // an image cannot be a file of its own
    burnIn: !original && (pending ? r.burnIn : subtitle !== null && (r.burnIn || !subtitle.isText)),
    remote: options.remote,
    ext: choice.container,
    estimate: choice.bytes ?? 0,
    bytes,
    missing: pending ? { language: r.audioLanguage ?? null, subtitleIndex: r.subtitleIndex } : null,
  };
}

/**
 * What the version of a download is called today: a stream's id goes with its address, and that is a new one each time the
 * list is made. `null` = the title has other versions but not this one, or two that could be it; `undefined` = it has no
 * versions at all, so nobody could say.
 */
export async function versionNow(s: Services, who: Who, e: Entry): Promise<Version | null | undefined> {
  const raw = await as(s, who).get(`/Items/${e.item.id}`, { Fields: "MediaSources" }, 30_000);
  const item = DtoSchema.parse(raw);
  // without any, Jellyfin lists the title itself, which has no name (`toVersions`)
  const list = (item.MediaSources ?? []).filter((x) => x.Name && sourceOrigin(item, x) === "stream");
  const found = list.find((x) => plainId(x.Id) === plainId(e.sourceId)) ?? onlyFile(e.sourceName, list);
  if (found) return { id: plainId(found.Id), name: found.Name ?? e.sourceName };
  return list.length ? null : undefined;
}

/** Looks again for a download the service did not have. `null` = it still does not, `gone` = not for this user any more. */
export async function lookAgain(s: Services, session: Session, e: Entry): Promise<NewDownload | null | "gone"> {
  const settings = s.settings.current();
  if (!settings) return null;
  const who = { session, ip: "unknown" };
  const found = await look(s, who, settings, {
    ...{ itemId: e.item.id, mediaSourceId: e.sourceId, name: e.sourceName },
    ...{ language: e.fetching?.language ?? null, doubt: true },
  });
  if ("code" in found) return found.code === "version-unavailable" ? null : "gone";
  if (found.options.pending) return null;
  const want = await wanted(s, who, found, {
    maxBitrate: e.maxBitrate,
    audioIndex: e.audioIndex,
    subtitleIndex: e.subtitle?.index ?? e.fetching?.subtitleIndex ?? -1,
    burnIn: e.burnIn,
  });
  return "code" in want || want.missing ? null : want;
}
