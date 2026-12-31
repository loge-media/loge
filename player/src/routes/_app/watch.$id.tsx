import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import type Hls from "hls.js";
import { ArrowLeft, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ItemDetail, PlayResponse, ProgressRequest, Version } from "../../../../src/player/contracts.ts";
import {
  buildProfile,
  type Caps,
  heightFor,
  MAX_BITRATE,
  maxHeight,
  QUALITY_STEPS,
} from "../../../../src/player/device-profile.ts";
import { isClip, isPlaceholder, sameLength } from "../../../../src/player/runtime.ts";
import { resolutionLabel, versionShort } from "../../features/item/labels.ts";
import { itemQuery, nextEpisodeQuery } from "../../features/item/queries.ts";
import { usePrefer } from "../../features/player/audio-preference.ts";
import { mediaStatus, SETTLES_MS, untilBack } from "../../features/player/away.ts";
import {
  type ChoiceInput,
  forQuality,
  type Running,
  readiness,
  smallerVersion,
} from "../../features/player/choose-version.ts";
import { PlayerControls, VersionMenu } from "../../features/player/controls.tsx";
import type { Diagnosis } from "../../features/player/diagnose.ts";
import { watchEnding } from "../../features/player/ending.ts";
import { Retries } from "../../features/player/headway.ts";
import { pieceFirst } from "../../features/player/hls-loader.ts";
import { audioLanguage, spokenLanguages } from "../../features/player/language.ts";
import { useLine } from "../../features/player/line.ts";
import { lineSpeed } from "../../features/player/measure.ts";
import {
  ahead,
  elsewhere,
  type Jumps,
  saysWhere,
  streamAt,
  WEBKIT_LEAD,
  watchJumps,
} from "../../features/player/open-at.ts";
import { probeCaps } from "../../features/player/probe.ts";
import { capOf, lowerStep, type Quality, stepLabel, useQuality } from "../../features/player/quality.ts";
import {
  backTarget,
  justBegun,
  keepsTracks,
  progressBody,
  resumeSpot,
  type Spot,
  secondsFor,
  subtitleSwitch,
  TICKS,
  type Tracks,
  versionsToTry,
} from "../../features/player/session.ts";
import { type Offers, StallHint } from "../../features/player/stall-hint.tsx";
import {
  afterAudioSwitch,
  afterSubtitleSwitch,
  afterVersion,
  preferFor,
  type StartInput,
  startAudio,
  startSubtitle,
} from "../../features/player/start-tracks.ts";
import { setTitleChoice, titleChoice, titleOf } from "../../features/player/title-choice.ts";
import { UpNext } from "../../features/player/up-next.tsx";
import { useConfig } from "../../features/shell/config.ts";
import { toast } from "../../features/shell/toast-store.ts";
import { useT } from "../../i18n/index.ts";
import { ApiError, api } from "../../lib/api.ts";
import { logClientError } from "../../lib/client-log.ts";
import { errorText, isNotReady } from "../../lib/errors.ts";
import { formatMbit } from "../../lib/format.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { episodeLabel } from "../../ui/media.tsx";

export const Route = createFileRoute("/_app/watch/$id")({
  validateSearch: (raw: Record<string, unknown>): { v?: string; restart?: boolean } => ({
    ...(typeof raw.v === "string" && /^[\w-]{1,64}$/.test(raw.v) ? { v: raw.v } : {}),
    ...(raw.restart === true ? { restart: true } : {}),
  }),
  component: WatchPage,
  staticData: { startsAsPicked: true },
});

/** For a list the server may have to wait for its encoder, as for a piece: a minute, hls.js by itself gives it ten seconds. */
const LIST_WAITS = { maxTimeToFirstByteMs: 60_000, maxLoadTimeMs: 90_000 };

/** One opened stream: everything that, when it changes, means a new play session on the server. */
interface Session {
  play: PlayResponse;
  versionId: string;
  startSeconds: number;
}

interface Opened {
  session: Session;
  /** The bitrate cap it was asked for with; null = none. */
  cap: number | null;
  /** Not as long as the file that ran before, or that the resume point is from. */
  otherLength: boolean;
}

interface StartOptions {
  versionId?: string | undefined;
  audioIndex?: number | undefined;
  subtitleIndex?: number | undefined;
  /** What ran before, and where it was; the resume point otherwise. */
  from?: Spot | undefined;
  /** The bitrate cap; without one what the chosen quality and the line give. */
  cap?: number | null | undefined;
  /** Go on in these languages instead of the preferred ones. */
  keep?: Tracks | undefined;
  /** A switch the user asked for: exactly this version, no fallback to another one. */
  explicit?: boolean;
}

/** The cap to start with: what "lower quality" gave in this film, else what the chosen quality and the line give. */
async function capNow(lowered: number | null): Promise<number | null> {
  if (lowered !== null) return lowered;
  const { quality } = useQuality.getState();
  return capOf(quality, quality === "auto" ? await lineSpeed() : null);
}

/** Back and Stop: back in the app, or to the title's page when the player was opened directly. */
function useLeave(itemId: string): () => void {
  const router = useRouter();
  return () => {
    const target = backTarget(router.history.canGoBack(), itemId);
    if (target.kind === "history") router.history.back();
    else void router.navigate({ to: "/item/$id", params: { id: target.id }, replace: true });
  };
}

/** To a title's page when a film is over, without the player staying behind it: Back leads to where one was before. */
function useToTitle(): (id: string) => void {
  const router = useRouter();
  const [from] = useState(() => router.state.resolvedLocation?.pathname);
  return (id) => {
    if (from === `/item/${id}` && router.history.canGoBack()) router.history.back();
    else void router.navigate({ to: "/item/$id", params: { id }, replace: true });
  };
}

function WatchPage() {
  const tr = useT();
  const { id } = Route.useParams();
  const search = Route.useSearch();
  // Always fresh on open: the resume point may have moved since the detail page loaded it (another device, or this
  // one a moment ago), and the start position is chosen from it.
  const item = useQuery({ ...itemQuery(id), staleTime: 0, refetchOnMount: "always" });
  // Timed while the title is on its way, if its page has not done so already.
  useEffect(() => {
    if (useQuality.getState().quality === "auto") void lineSpeed();
  }, []);
  const leave = useLeave(id);
  const toTitle = useToTitle();
  useDocumentTitle(item.data ? `${item.data.name} · ${tr.t("player.title")}` : tr.t("player.title"));
  const ready = Boolean(item.data) && item.isFetchedAfterMount;

  return (
    <div className="fixed inset-0 z-[100] bg-black text-white">
      {!ready && !item.isError && <Status text={tr.t("player.preparing")} />}
      {item.isError && !item.data && (
        <>
          <Status text={errorText(item.error, tr)} spin={false} />
          <div aria-hidden="true" data-window-bar className="lg-window-edge" />
          <button
            type="button"
            aria-label={tr.t("player.back")}
            onClick={leave}
            className="lg-icon-btn lg-window-back absolute top-[max(16px,env(safe-area-inset-top))] left-4"
          >
            <ArrowLeft aria-hidden="true" />
          </button>
        </>
      )}
      {ready && item.data ? (
        <Player
          key={`${id}-${search.v ?? ""}`}
          item={item.data}
          wantVersion={search.v}
          restart={search.restart}
          toTitle={toTitle}
        />
      ) : null}
    </div>
  );
}

function Status({ text, spin = true }: { text: string; spin?: boolean }) {
  return (
    <div className="pointer-events-none absolute inset-0 grid place-items-center p-6 text-center" role="status">
      <div className="flex items-center gap-3 text-ink-2">
        {spin && <Loader2 aria-hidden="true" className="size-5 animate-spin motion-reduce:animate-none" />}
        <span>{text}</span>
      </div>
    </div>
  );
}

/** Ask the server to open one version. A stream lists its tracks only once Jellyfin has opened it: then the audio
 * language is chosen and, when needed, asked for once more. */
async function openVersion(
  item: ItemDetail,
  v: Version,
  opts: StartOptions,
  at: number,
  cap: number | null,
  input: StartInput,
  caps: Caps,
  /** version → the id the server has for it now: a stream gets a new one when its film has just arrived */
  ids: Map<string, string>,
): Promise<PlayResponse> {
  const maxBitrate = cap ?? MAX_BITRATE;
  const encodeHeight = cap !== null && readiness(v, caps, cap) === 2 ? heightFor(cap) : undefined;
  const profile = buildProfile(caps, maxBitrate, encodeHeight) as unknown as Record<string, unknown>;
  const audioIndex = opts.audioIndex ?? startAudio(v.audio, input) ?? undefined;
  const subtitleIndex = opts.subtitleIndex ?? startSubtitle(v, audioIndex ?? null, input);
  const ask = async (audio: number | undefined, subtitle: number) => {
    const play = await api.play(item.id, {
      mediaSourceId: ids.get(v.id) ?? v.id,
      ...(audio !== undefined ? { audioIndex: audio } : {}),
      subtitleIndex: subtitle,
      startTicks: Math.round(at * TICKS),
      profile,
      maxBitrate,
    });
    ids.set(v.id, play.mediaSourceId);
    return play;
  };
  let play = await ask(audioIndex, subtitleIndex);
  const wanted = audioIndex === undefined ? startAudio(play.audio, input) : null;
  if (wanted !== null && wanted !== play.audioIndex) {
    play = await ask(wanted, opts.subtitleIndex ?? startSubtitle(play, wanted, input));
  } else if (v.subtitles.length === 0 && opts.subtitleIndex === undefined && play.subtitles.length > 0) {
    const sub = startSubtitle(play, play.audioIndex, input);
    if (sub !== play.subtitleIndex) {
      if (play.subtitles.find((s) => s.index === sub)?.url) play = { ...play, subtitleIndex: sub };
      // an image that was picked: only the server can draw it
      else if (!opts.keep) play = await ask(play.audioIndex ?? undefined, sub);
    }
  }
  return play;
}

function Player({
  item: opened,
  wantVersion,
  restart,
  toTitle,
}: {
  item: ItemDetail;
  wantVersion?: string;
  restart?: boolean;
  toTitle: (id: string) => void;
}) {
  const tr = useT();
  const { t } = tr;
  const qc = useQueryClient();
  const router = useRouter();
  const config = useConfig();
  const prefer = usePrefer(config.language.audio);
  const leave = useLeave(opened.id);
  // The title as it was when the player opened: a refetch (window focus, after a report) must not restart playback.
  const [item] = useState(opened);
  const video = useRef<HTMLVideoElement>(null);
  const hls = useRef<Hls | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  // The subtitle on screen. Kept apart from the session: switching a text subtitle only toggles a <track>.
  const [subtitleIndex, setSubtitleIndex] = useState(-1);
  const subtitleRef = useRef(-1);
  const [error, setError] = useState<string | null>(null);
  // The version is what is wrong, so another one may well play.
  const [offerVersions, setOfferVersions] = useState(false);
  const [preparing, setPreparing] = useState(t("player.preparing"));
  const [switching, setSwitching] = useState(false);
  // The film broke off because the server is not there ("away"), or it is opened again after that. It goes on by itself.
  const [away, setAway] = useState<false | "away" | "opening">(false);
  // "soon": the last minute. "over": it has ended, and its stream is closed. "clip": what ended was not the title.
  const [ending, setEnding] = useState<"soon" | "over" | "clip" | null>(null);
  const quality = useQuality((s) => s.quality);
  // What the running stream may need. Not part of the session: another cap that changes nothing needs no new stream.
  const [cap, setCap] = useState<number | null>(null);
  // "Lower quality" in this film, below what the chosen quality gives.
  const lowered = useRef<number | null>(null);
  // The version the user chose by hand. Another quality does not take it away.
  const picked = useRef(wantVersion);
  // A lower quality was tried because the server could not keep up. If that did not help, the next one will not either.
  const serverTried = useRef(false);
  // The running session's report state. `pos` is the last real playback position: tearing the stream down resets
  // currentTime to 0, and a stop at 0 would make Jellyfin forget the resume point.
  const live = useRef<{ started: boolean; stopped: boolean; last: number; pos: number } | null>(null);
  const caps = useRef(probeCaps());
  // The language list as it was when this title opened; switching the device preference mid-film changes nothing.
  const preferRef = useRef(prefer);
  /** The languages to start with: what was picked for this title, as it is now, before that list. */
  const languages = useCallback(
    (keep?: Tracks): StartInput => ({
      prefer: preferRef.current,
      originalLanguage: item.originalLanguage,
      choice: titleChoice(titleOf(item)),
      keep,
    }),
    [item],
  );
  const trRef = useRef(tr);
  useEffect(() => {
    trRef.current = tr;
  });
  // Each start or switch gets a number; an answer for an older one is dropped.
  const generation = useRef(0);
  const lastStart = useRef<StartOptions>({});
  // Where each version was left, for switching back to one of another length.
  const left = useRef<Spot[]>([resumeSpot(item, restart)]);
  // Files of different lengths were opened, so the position Jellyfin has may be another one's than the running file's.
  const otherLengths = useRef(false);
  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );

  const showSubtitle = useCallback((index: number) => {
    subtitleRef.current = index;
    setSubtitleIndex(index);
  }, []);

  /** The current playback position, read from the element while the session runs. */
  const position = useCallback((): number => {
    const r = live.current;
    const el = video.current;
    if (r && !r.stopped && el && el.readyState > 0) r.pos = el.currentTime;
    return r?.pos ?? 0;
  }, []);

  const ids = useRef(new Map<string, string>());

  /**
   * Opens a version where it should start: where `from` is (the running version, else the resume point) if the two are
   * about as long. The file's length is only certain once it is open, so that can take a second try.
   */
  const openAt = useCallback(
    async (v: Version, opts: StartOptions, cap: number | null): Promise<Opened> => {
      const from = opts.from ?? resumeSpot(item, restart);
      const secondsIn = (runtimeTicks: number | null) =>
        secondsFor({ versionId: v.id, runtimeTicks }, from, left.current);
      const input = languages(opts.keep);
      const open = (at: number) => openVersion(item, v, opts, at, cap, input, caps.current, ids.current);
      const before = left.current.findLast((s) => s.versionId === v.id);
      const guess = secondsIn(v.runtimeTicks ?? before?.runtimeTicks ?? null);
      let play = await open(guess);
      const startSeconds = secondsIn(play.runtimeTicks);
      if (startSeconds !== guess) play = await open(startSeconds);
      const fits = v.id === from.versionId || sameLength(play.runtimeTicks, from.runtimeTicks);
      return {
        session: { play, versionId: v.id, startSeconds },
        cap,
        otherLength: !fits && from.seconds > 0,
      };
    },
    [item, restart, languages],
  );

  const show = useCallback(
    ({ session, cap, otherLength }: Opened, from: Spot | undefined) => {
      if (from) left.current.push(from);
      if (otherLength) otherLengths.current = true;
      if (otherLength && session.startSeconds === 0) toast(trRef.current.t("player.otherLength"));
      showSubtitle(session.play.subtitleIndex);
      setCap(cap);
      setSession(session);
    },
    [showSubtitle],
  );

  /** What decides between the versions, for a cap. */
  const choice = useCallback(
    (maxBitrate: number | null): ChoiceInput => {
      const { prefer, originalLanguage, choice } = languages();
      return {
        prefer: preferFor(prefer, choice),
        originalLanguage,
        caps: caps.current,
        runtimeTicks: item.runtimeTicks,
        last: item.lastVersion,
        picked: choice.audio,
        maxBitrate,
      };
    },
    [item, languages],
  );

  const start = useCallback(
    async (opts: StartOptions) => {
      const mine = ++generation.current;
      lastStart.current = opts;
      setError(null);
      setOfferVersions(false);
      const { t } = trRef.current;
      const cap = opts.cap !== undefined ? opts.cap : await capNow(lowered.current);
      if (mine !== generation.current) return;
      const want = opts.versionId ?? wantVersion;
      const list = versionsToTry(item.versions, want, choice(cap), opts.explicit === true);
      // Only files that may be another film: the title's page says so and lets the user pick one.
      if (list.length === 0 && item.versions.some((v) => v.unsure)) {
        void router.navigate({ to: "/item/$id", params: { id: item.id }, replace: true });
        return;
      }
      let notReady: unknown;
      for (const [i, v] of list.entries()) {
        setPreparing(i === 0 ? t("player.preparing") : t("player.nextVersion"));
        try {
          const opened = await openAt(v, opts, cap);
          if (mine !== generation.current) return;
          show(opened, opts.from);
          return;
        } catch (err) {
          if (mine !== generation.current) return;
          const unavailable = err instanceof ApiError && err.code === "version-unavailable";
          if (isNotReady(err)) notReady ??= err;
          // One picked by hand that the debrid service is still fetching: the user decides what to watch instead.
          if (!opts.explicit && unavailable && !(isNotReady(err) && v.id === want)) continue;
          setError(errorText(err, trRef.current));
          setOfferVersions(unavailable);
          return;
        }
      }
      if (mine !== generation.current) return;
      setError(notReady ? errorText(notReady, trRef.current) : t("player.noVersion"));
      setOfferVersions(true);
    },
    [item, wantVersion, openAt, show, router, choice],
  );

  useEffect(() => {
    void start({});
  }, [start]);

  // One effect per opened stream: attach it (native HLS on Safari/iOS and wherever hls.js can't run, hls.js elsewhere,
  // `src` for direct), report start, every 10 s, on pause and seek, and stop when the stream goes, whether the page is
  // left inside the app, the tab closes or another stream replaces this one.
  useEffect(() => {
    // Captured here: on unmount React has cleared the ref before this cleanup runs.
    const el = video.current;
    if (!session || !el) return;
    const { play, startSeconds } = session;
    const c = caps.current;
    let cancelled = false;
    // Jellyfin remembers a film there, but this is what the debrid service sends in its place by now.
    let placeholder = false;
    const fromStream = item.versions.some((v) => v.id === session.versionId && v.origin === "stream");
    const r = { started: false, stopped: false, last: 0, pos: startSeconds };
    live.current = r;

    /** Loaded once more and not yet back at its place: the element's time says nothing. */
    let reopens = false;

    const begun = () => !r.started && justBegun(otherLengths.current, r.pos, play.runtimeTicks);
    const report = (event: ProgressRequest["event"], leaving = false): Promise<void> | undefined => {
      if (r.stopped) return undefined;
      // Read before the stream is torn down (that resets currentTime to 0); the cleanup below reports first.
      if (el.readyState > 0 && !reopens) r.pos = el.currentTime;
      if (event === "stop") r.stopped = true;
      const silent = placeholder || isClip(play.runtimeTicks, item.runtimeTicks) || begun();
      const body = progressBody(event, play, r.pos, el.paused, subtitleRef.current, silent);
      // keepalive: the last report outlives the page.
      if (leaving) return api.progressOnLeave(item.id, body);
      return api.progress(item.id, body).catch(() => undefined);
    };

    let letGo = () => {};
    /** Only for a stream whose list is right for one place at a time. */
    let jumps: Jumps | null = null;
    /** Not paused by anyone. */
    let runs = true;
    const watching = watchEnding(el, {
      length: (play.runtimeTicks ?? 0) / TICKS,
      pieces: play.hls,
      soon: () => setEnding("soon"),
      over: () => {
        // An iPhone's own full screen would stay in front of what comes next.
        (el as HTMLVideoElement & { webkitExitFullscreen?: () => void }).webkitExitFullscreen?.();
        generation.current += 1;
        setEnding(isPlaceholder(play.runtimeTicks, item.runtimeTicks, item.kind) ? "clip" : "over");
        setSession(null);
      },
    });

    const useHlsJs = play.hls && c.mse && !(c.nativeHls && c.browser === "webkit");
    if (useHlsJs) {
      // Loaded on first use, so the first page load stays small.
      void import("hls.js").then(({ default: HlsCtor }) => {
        if (cancelled) return;
        const h = new HlsCtor({
          startPosition: startSeconds,
          maxBufferLength: 60,
          backBufferLength: 60,
          fLoader: pieceFirst(HlsCtor),
          // The list of a film that is only repacked waits for the piece to start with.
          playlistLoadPolicy: {
            default: { ...HlsCtor.DefaultConfig.playlistLoadPolicy.default, ...LIST_WAITS },
          },
        });
        hls.current = h;
        let url = play.url;
        const retries = new Retries();
        // A dropped connection: try again where it stopped before giving up. A server that converts slowly is not one:
        // as long as its encoder gets on, there is something to wait for.
        let backAt = Number.NEGATIVE_INFINITY;
        // hls.js does not ask by itself for a list it never got
        const load = () => (h.levels.length ? h.startLoad() : h.loadSource(url));
        /** Only for a stream that says where it starts: opens it anew there. */
        let open = (_: number) => {};
        let turn = 0;
        const again = async () => {
          const was = await untilBack(() => cancelled);
          if (cancelled) return;
          if (was) {
            backAt = performance.now();
            retries.came();
            if (!saysWhere(url)) return load();
            // The server cuts the film elsewhere after a restart, so its list is asked for again. What is loaded plays on
            // until then.
            const mine = turn;
            while (ahead(el) > 1) {
              await new Promise((done) => window.setTimeout(done, 250));
              if (cancelled || mine !== turn) return;
            }
            open(el.currentTime || r.pos);
            return;
          }
          const settles = performance.now() - backAt < SETTLES_MS;
          const [health] = await Promise.all([
            api.playHealth(item.id, play.playSessionId, play.fps ?? null).catch(() => null),
            new Promise((done) => window.setTimeout(done, settles ? Math.max(retries.pause, 3_000) : retries.pause)),
          ]);
          if (cancelled) return;
          if (retries.again(health?.transcode?.reached, Date.now()) || settles) load();
          else setError(trRef.current.t("player.interrupted"));
        };
        h.on(HlsCtor.Events.ERROR, (_e, data) => {
          if (!data.fatal) return;
          logClientError("warn", "player hls fatal", `${data.type} ${data.details}`);
          if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR) h.recoverMediaError();
          else if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR) void again();
          else setError(trRef.current.t("player.interrupted"));
        });
        h.on(HlsCtor.Events.FRAG_LOADED, () => retries.came());
        h.on(HlsCtor.Events.FRAG_BUFFERED, (_e, { frag }) => {
          if (frag.endList) watching.lastPiece();
        });
        let goOn = true;
        let at = startSeconds;
        h.loadSource(url);
        h.attachMedia(el);
        h.on(HlsCtor.Events.MANIFEST_PARSED, () => {
          const to = saysWhere(url) ? elsewhere(el, at) : null;
          if (to !== null) return open(to);
          reopens = false;
          if (goOn) void el.play().catch(() => undefined);
        });
        if (!saysWhere(url)) return;
        // Until it is there the element says where it will be, and a jump of ten seconds counts from there.
        if (at > 0) el.currentTime = at;
        open = (to) => {
          turn++;
          r.pos = at = to;
          // While it loads the element counts as paused.
          if (el.readyState > 0) goOn = !el.paused;
          reopens = true;
          jumps?.opens(to);
          url = streamAt(url, to);
          h.config.startPosition = to;
          h.loadSource(url);
          el.currentTime = to;
        };
        jumps = watchJumps(el, () => r.pos, open);
        jumps.opens(startSeconds);
      });
    } else {
      // A file or native HLS stream the element can't load or decode: say so instead of a black screen.
      const onError = () => void broke();
      let at = startSeconds;
      let goOn = true;
      let loaded = false;
      /** Loaded again where it broke off, and not a second got on since. */
      let again: number | null = null;
      let backAt = Number.NEGATIVE_INFINITY;
      const load = () => {
        jumps?.opens(at);
        el.src = streamAt(play.url, at, WEBKIT_LEAD);
        // Until it is there the element says where it will be, and a jump of ten seconds counts from there.
        if (at > 0 && saysWhere(play.url)) el.currentTime = at;
      };
      const open = (to: number) => {
        r.pos = at = to;
        // While it loads the element counts as paused.
        if (loaded) goOn = !el.paused;
        loaded = false;
        reopens = true;
        load();
      };
      const broke = async () => {
        const spot = loaded ? el.currentTime : at;
        // A browser may count a film that breaks off as paused. Nobody paused it, so what came before decides.
        const stopped = el.paused;
        const ran = loaded ? runs : goOn;
        const lost = r.started && again !== spot;
        const was = await untilBack(
          () => cancelled,
          () => setAway("away"),
        );
        if (cancelled) return;
        if (was) backAt = performance.now();
        let retry = was;
        if (!was && (lost || performance.now() - backAt < SETTLES_MS)) {
          // Jellyfin answers before it has its films. So a film that ran, or fails right after a start, is asked for
          // again. One that is refused or gone is not.
          setAway("opening");
          const status = await mediaStatus(play.url);
          if (cancelled) return;
          if (status !== null && status >= 500 && lost) backAt = performance.now();
          const settles = performance.now() - backAt < SETTLES_MS;
          retry =
            status === null || status >= 500
              ? settles
              : status < 400 && (settles || (lost && el.error?.code === MediaError.MEDIA_ERR_NETWORK));
          if (retry && again === spot) await new Promise((go) => window.setTimeout(go, 3_000));
          if (cancelled) return;
        }
        if (retry) {
          // someone may have jumped or pressed play while it waited
          r.pos = at = again = loaded ? el.currentTime : el.currentTime || spot;
          goOn = !el.paused || (stopped && ran);
          loaded = false;
          reopens = true;
          load();
          return;
        }
        setAway(false);
        logClientError("warn", "player media error", `${play.method} ${el.error?.code ?? "?"}`);
        setError(trRef.current.t("player.failed"));
        setOfferVersions(true);
      };
      const onMeta = () => {
        const to = saysWhere(play.url) ? elsewhere(el, at) : null;
        if (to !== null) return open(to);
        loaded = true;
        setAway(false);
        if (fromStream && !play.hls && isPlaceholder(el.duration * TICKS, item.runtimeTicks, item.kind)) {
          placeholder = true;
          logClientError("warn", "player placeholder", `${Math.round(el.duration)} s`);
          setSession(null);
          setError(trRef.current.t("version.fetching"));
          setOfferVersions(true);
          return;
        }
        // Direct play starts at 0; a native HLS stream from Jellyfin starts at `startTicks` already, so only a
        // stream that reports a position before it needs the jump.
        if (at > 0 && (!play.hls || el.currentTime + 1 < at)) el.currentTime = at;
        reopens = false;
        if (goOn) void el.play().catch(() => undefined);
      };
      if (play.hls && saysWhere(play.url)) jumps = watchJumps(el, () => r.pos, open);
      el.addEventListener("error", onError);
      el.addEventListener("loadedmetadata", onMeta);
      letGo = () => {
        el.removeEventListener("error", onError);
        el.removeEventListener("loadedmetadata", onMeta);
        setAway(false);
      };
      load();
    }

    const onPlaying = () => {
      if (!r.started && !begun()) {
        r.started = true;
        void report("start");
      }
    };
    const onTime = () => {
      if (el.readyState > 0 && !reopens && !r.stopped) r.pos = el.currentTime;
      if (!el.paused) onPlaying();
      const now = Date.now();
      if (r.started && now - r.last > 10_000) {
        r.last = now;
        void report("progress");
      }
    };
    const onPlay = () => {
      runs = true;
    };
    const onPause = (e: Event) => {
      if (e.type === "pause") runs = false;
      if (r.started) void report("progress");
    };
    const onLeave = () => void report("stop", true);
    el.addEventListener("playing", onPlaying);
    el.addEventListener("timeupdate", onTime);
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("seeked", onPause);
    window.addEventListener("pagehide", onLeave);
    return () => {
      cancelled = true;
      letGo();
      jumps?.stop();
      watching.stop();
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("timeupdate", onTime);
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("seeked", onPause);
      window.removeEventListener("pagehide", onLeave);
      // Stop before the source goes: Jellyfin stores the resume point and the server ends the transcode. Sent even
      // when playback never began, since the play session (and a transcode) exists from the play request on.
      const stopped = report("stop", true);
      // Lists and the detail page show the new resume point once the server has it.
      void Promise.resolve(stopped).finally(() => {
        void qc.invalidateQueries({ queryKey: ["home"] });
        void qc.invalidateQueries({ queryKey: ["item", item.id] });
        void qc.invalidateQueries({ queryKey: ["library"] });
      });
      if (live.current === r) live.current = null;
      hls.current?.destroy();
      hls.current = null;
      el.removeAttribute("src");
      el.load();
    };
  }, [session, item, qc]);

  // Text subtitles are <track>s; only the chosen one shows. Switching them needs no new stream. While a film loads, the
  // browser sets them by rules of its own: Chromium adds the one in its language, WebKit turns the chosen one off.
  useEffect(() => {
    const el = video.current;
    if (!el || !session) return;
    const settle = () => {
      // an iPhone's own full screen has a menu of its own for them
      if ((el as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }).webkitDisplayingFullscreen) return;
      for (const track of Array.from(el.textTracks)) {
        const mode = track.id === `sub-${subtitleIndex}` ? "showing" : "disabled";
        if (track.mode !== mode) track.mode = mode;
      }
    };
    settle();
    el.addEventListener("loadedmetadata", settle);
    el.textTracks.addEventListener("change", settle);
    return () => {
      el.removeEventListener("loadedmetadata", settle);
      el.textTracks.removeEventListener("change", settle);
    };
  }, [session, subtitleIndex]);

  // After an episode comes the next one, after the last one the series, after a film its page. A clip that a debrid
  // service sends in place of an episode is none: back to where another version can be picked.
  const over = ending === "over" || ending === "clip";
  const series = item.kind === "Episode" && ending !== "clip" ? item.seriesId : null;
  const following = useQuery({
    ...nextEpisodeQuery(series ?? "", item.id),
    enabled: ending !== null && series !== null,
    // A server that is away in the last minute is mostly back before the end.
    refetchInterval: (q) => (ending === "soon" && q.state.status === "error" ? 5_000 : false),
  });
  const next = over && series !== null ? following.data : undefined;
  const nothingNext = over && (series === null || next === null || following.isError);
  const toTitleRef = useRef(toTitle);
  useEffect(() => {
    toTitleRef.current = toTitle;
  });
  useEffect(() => {
    if (nothingNext) toTitleRef.current(series ?? item.id);
  }, [nothingNext, series, item.id]);

  const running = (): Spot | undefined =>
    session
      ? { versionId: session.versionId, runtimeTicks: session.play.runtimeTicks, seconds: position() }
      : undefined;

  /**
   * An explicit switch (audio, image subtitle, version, quality) at the current position. While a stream plays it
   * keeps playing (paused) until the new one is open; if the new one fails, it says so and carries on where it was.
   * `tries`: versions to go on in without anybody noticing. One that turns out to be of another length, or to lack the
   * language that is on, is left alone; the last one is taken as it is. Answers whether the new stream is on.
   */
  const switchTo = async (
    opts: Omit<StartOptions, "explicit" | "from">,
    tries: readonly Version[] = [],
  ): Promise<boolean> => {
    const current = session;
    // The running cap stays across audio and subtitle switches. Another version gets the one of the chosen quality.
    if (opts.versionId) lowered.current = null;
    const next: StartOptions = {
      ...opts,
      versionId: opts.versionId ?? tries.at(-1)?.id ?? current?.versionId,
      cap: opts.cap !== undefined ? opts.cap : current && !opts.versionId ? cap : undefined,
      from: running(),
      explicit: true,
    };
    // The same file: the very same tracks.
    if (current && next.versionId === current.versionId) {
      next.audioIndex ??= current.play.audioIndex ?? undefined;
      next.subtitleIndex ??= subtitleIndex;
    }
    const el = video.current;
    const v = item.versions.find((x) => x.id === next.versionId);
    if (!current || !el || error || !v) {
      await start(next);
      return false;
    }
    const mine = ++generation.current;
    const wasPlaying = !el.paused;
    el.pause();
    setSwitching(true);
    try {
      const nextCap = next.cap !== undefined ? next.cap : await capNow(null);
      let opened: Opened | undefined;
      const keep = tracksOn();
      for (const other of tries.slice(0, -1)) {
        const asked = { ...next, versionId: other.id, audioIndex: undefined, subtitleIndex: undefined, keep };
        const found = await openAt(other, asked, nextCap).catch(() => undefined);
        if (mine !== generation.current) return false;
        if (!found || found.otherLength || !keepsTracks(found.session.play, keep)) continue;
        opened = found;
        Object.assign(next, asked);
        break;
      }
      opened ??= await openAt(v, next, nextCap);
      if (mine !== generation.current) return false;
      lastStart.current = { ...next, cap: nextCap };
      // The old session's cleanup reports its stop and ends its transcode.
      show(opened, next.from);
      // A film only: in a series the other episodes still have the language.
      if (opts.versionId && titleOf(item) === item.id) {
        setTitleChoice(item.id, afterVersion(titleChoice(item.id), spokenLanguages(opened.session.play.audio)));
      }
      return true;
    } catch (err) {
      if (mine !== generation.current) return false;
      toast(errorText(err, trRef.current));
      if (wasPlaying) void el.play().catch(() => undefined);
      return false;
    } finally {
      if (mine === generation.current) setSwitching(false);
    }
  };

  /** The languages that are on now. */
  const tracksOn = (): Tracks => ({
    audio: session ? audioLanguage(session.play.audio, session.play.audioIndex) : null,
    subtitle: session?.play.subtitles.find((s) => s.index === subtitleIndex) ?? null,
  });
  const now = (): Running => ({
    versionId: session?.versionId ?? "",
    audio: tracksOn().audio,
    picked: picked.current,
  });

  /** Goes on with another cap: in the version that is best for it, or the running one made smaller by the server. */
  const recap = (next: number | null) => {
    if (!session || error) {
      void start({ ...lastStart.current, cap: next, from: running() ?? lastStart.current.from });
      return;
    }
    // The resume point has been used; what plays now says where to go on.
    const list = forQuality(item.versions, now(), { ...choice(next), last: null });
    const { play } = session;
    const goesOn = !play.videoTranscode && (next === null || (play.bitrate !== null && play.bitrate <= next));
    if (list.length < 2 && (next === cap || goesOn)) setCap(next);
    else void switchTo({ cap: next }, list);
  };

  const chooseQuality = async (choice: Quality) => {
    useQuality.getState().set(choice);
    lowered.current = null;
    serverTried.current = false;
    // Timed while the film loads, the line would look slower than it is.
    const line = useLine.getState().bps ?? (choice === "auto" ? await lineSpeed() : null);
    recap(capOf(choice, line));
  };

  // A switch in the film counts for the next start of this title too, as if it had been picked on its page.
  const chooseSubtitle = async (index: number) => {
    if (!session) return;
    const { play } = session;
    const how = subtitleSwitch(play, subtitleIndex, index);
    if (how === "none") return;
    if (how === "track") showSubtitle(index);
    else if (!(await switchTo({ subtitleIndex: index, audioIndex: play.audioIndex ?? undefined }))) return;
    setTitleChoice(titleOf(item), afterSubtitleSwitch(play, play.audioIndex, index, languages()));
  };

  const chooseAudio = async (index: number) => {
    if (!session || index === session.play.audioIndex) return;
    const { audio } = session.play;
    if (!(await switchTo({ audioIndex: index, subtitleIndex }))) return;
    setTitleChoice(titleOf(item), afterAudioSwitch(audio, index, languages()));
  };

  const chooseVersion = (versionId: string) => {
    picked.current = versionId;
    serverTried.current = false;
    if (session && versionId === session.versionId && !error) return;
    void switchTo({ versionId });
  };

  const retry = () => void start({ ...lastStart.current, from: running() ?? lastStart.current.from });

  const current = session ? item.versions.find((v) => v.id === session.versionId) : undefined;
  // How tall the picture is that the server makes, for the badge and for what a lower quality would save it.
  const encoded = session?.play.videoTranscode
    ? Math.min(current?.height ?? 2160, cap === null ? maxHeight(caps.current) : heightFor(cap))
    : null;

  /** What helps against this stall. */
  const offers = (d: Diagnosis): Offers => {
    if (!session) return {};
    const needs = session.play.bitrate ?? current?.bitrate ?? null;
    const server = d.cause === "server";
    // Converting less than 720p is hardly cheaper, so one try is enough to know that the server is too slow.
    const lower = !d.lower
      ? null
      : server
        ? serverTried.current || !encoded
          ? null
          : (QUALITY_STEPS.find((s) => heightFor(s) < encoded && (cap === null || s < cap)) ?? null)
        : lowerStep(cap ?? MAX_BITRATE, needs, d.bandwidth);
    // Ready to play: for a slow server whatever goes through, else only what needs clearly less.
    const below = server ? (cap ?? MAX_BITRATE) : d.bandwidth !== null ? d.bandwidth * 0.7 : (needs ?? 0) * 0.6;
    const smaller = d.other ? smallerVersion(item.versions, now(), below, choice(null)) : undefined;
    // "Other version": the next one in the list after the current one, never one that may be another film.
    const others = item.versions.filter((v) => !v.unsure || v.id === session.versionId);
    const other =
      others.length > 1 ? others[(others.findIndex((v) => v.id === session.versionId) + 1) % others.length] : undefined;
    const to = (v: Version, byHand?: string) => () => {
      picked.current = byHand;
      void switchTo({ versionId: v.id, keep: tracksOn() });
    };
    return {
      ...(lower
        ? {
            lower: () => {
              if (server) serverTried.current = true;
              lowered.current = lower;
              void switchTo({ cap: lower });
            },
          }
        : {}),
      ...(smaller ? { smaller: { version: smaller, run: to(smaller) } } : {}),
      ...(d.other && !smaller && other ? { other: to(other, other.id) } : {}),
    };
  };

  const episode = item.kind === "Episode" ? episodeLabel(item, tr) : null;
  const title = item.kind === "Episode" ? [item.seriesName, episode, item.name].filter(Boolean).join(" · ") : item.name;
  const method = session
    ? session.play.method === "DirectPlay"
      ? t("player.methodDirect")
      : session.play.videoTranscode
        ? [
            t("player.methodTranscode"),
            cap !== null && session.play.bitrate
              ? `${resolutionLabel(encoded)} · ${formatMbit(session.play.bitrate, tr)}`
              : null,
          ]
            .filter(Boolean)
            .join(" · ")
        : t("player.methodRemux")
    : null;

  return (
    <>
      {/* biome-ignore lint/a11y/useMediaCaption: subtitles are added as <track> children when the version has them */}
      <video ref={video} className="absolute inset-0 size-full bg-black" playsInline>
        {session?.play.subtitles
          .filter((s) => s.url)
          .map((s) => (
            <track
              key={`${session.play.playSessionId}-${s.index}`}
              id={`sub-${s.index}`}
              kind="subtitles"
              src={s.url ?? ""}
              srcLang={s.language ?? "und"}
              label={s.title ?? s.language ?? String(s.index)}
            />
          ))}
      </video>

      {!over && (
        <PlayerControls
          video={video}
          title={title}
          badge={session ? [current ? versionShort(current, tr) : null, method].filter(Boolean).join(" · ") : null}
          ready={Boolean(session) && !error}
          runtime={session?.play.runtimeTicks ? session.play.runtimeTicks / TICKS : 0}
          audio={session?.play.audio ?? []}
          audioIndex={session?.play.audioIndex ?? null}
          subtitles={session?.play.subtitles ?? []}
          subtitleIndex={subtitleIndex}
          versions={item.versions}
          versionId={session?.versionId ?? null}
          prefer={prefer}
          originalLanguage={item.originalLanguage}
          quality={quality !== "auto" && lowered.current ? (lowered.current as Quality) : quality}
          auto={cap !== null ? stepLabel(cap, tr) : null}
          onQuality={(q) => void chooseQuality(q)}
          onBack={leave}
          onAudio={(index) => void chooseAudio(index)}
          onSubtitle={(index) => void chooseSubtitle(index)}
          onVersion={chooseVersion}
        />
      )}

      {session && !error && !switching && (
        <StallHint video={video} hls={hls} itemId={item.id} play={session.play} offers={offers} away={away} />
      )}
      {((!session && !error) || switching) && <Status text={preparing} />}
      {next && !nothingNext && (
        <UpNext
          next={next}
          onPlay={() => void router.navigate({ to: "/watch/$id", params: { id: next.id }, replace: true })}
          onSeries={() => toTitle(series ?? item.id)}
          onBack={leave}
        />
      )}
      {error && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center p-6 text-center">
          <div role="alert" className="pointer-events-auto max-w-xl rounded-xl bg-black/70 px-6 py-5">
            <p className="text-lg font-semibold">{error}</p>
            <div data-remote-row className="mt-4 flex flex-wrap justify-center gap-3">
              {offerVersions && item.versions.length > 1 && (
                <VersionMenu
                  words={t("version.other")}
                  versions={item.versions}
                  versionId={null}
                  prefer={prefer}
                  originalLanguage={item.originalLanguage}
                  onVersion={chooseVersion}
                />
              )}
              <button type="button" className="lg-btn lg-btn-glass lg-glass" onClick={retry}>
                {t("common.retry")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
