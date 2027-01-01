// A film Jellyfin only repacks, through the player server, as an app and as the browser play it (docs/player.md §2.7e):
// wherever it is opened, the list is right about the piece there, and the pieces that follow are of one encoder.
import { describe, expect, it, vi } from "vitest";
import { PlayResponseSchema } from "../src/player/contracts.ts";
import { readList, timeOfPiece } from "../src/player/hls-time.ts";
import { Runs } from "../src/player/runs.ts";
import { harness, IDS } from "./fakes/jellyfin.ts";

/** Keyframes as they come out of an encoder left to itself: some close together, some ten seconds apart. */
const KEYS: number[] = [0];
while ((KEYS.at(-1) as number) < 595)
  KEYS.push((KEYS.at(-1) as number) + ([2, 10, 4.5, 1.5, 8, 10, 10, 3][KEYS.length % 8] ?? 5));

async function opened(startTicks: number | undefined = undefined, over: { copied?: boolean; patience?: number } = {}) {
  const h = harness({}, over.patience ? { mediaPatienceMs: over.patience } : {});
  if (over.copied !== false) h.jf.state.copied = { seconds: 600, keys: KEYS };
  let cookie = await h.login();
  /** The same person signs in once more in another tab. */
  const signInAgain = async () => {
    cookie = await h.login();
  };
  const asked = { mediaSourceId: IDS.streamSource, subtitleIndex: -1, maxBitrate: 80_000_000, startTicks };
  const profile = { Name: "test", MaxStreamingBitrate: 80_000_000, DirectPlayProfiles: [] };
  const res = await h.post(`/api/items/${IDS.streamFilm}/play`, { ...asked, profile }, cookie);
  const play = PlayResponseSchema.parse(await res.json());
  const near = (from: string, uri: string) => new URL(uri, `http://player.test${from}`);
  const text = async (url: URL, init: RequestInit = {}) => {
    const got = await h.request(url.pathname + url.search, { ...init, headers: { Cookie: cookie } });
    return { status: got.status, body: Buffer.from(await got.arrayBuffer()) };
  };

  /** Opens the stream at this second as a player does, and plays on from there. */
  async function open(at: number, count = 5, lead = 0) {
    const url = play.url.replace(/LogeAt=[^&]*/, `LogeAt=${at}${lead ? `&LogeLead=${lead}` : ""}`);
    const master = (await text(near("/", url))).body.toString();
    const variant = near(url, master.split("\n").find((l) => l.startsWith("main")) as string);
    const list = await text(variant);
    if (list.status !== 200) return { status: list.status, text: "", starts: [], pieces: [] };
    const read = readList(list.body.toString()) as NonNullable<ReturnType<typeof readList>>;
    const from = read.pieces.findIndex((p) => p.start + p.length > Math.max(0, at - lead));
    const init = (await text(near(variant.pathname, read.init as string))).body;
    const starts: number[] = [];
    for (const p of read.pieces.slice(from, from + count))
      starts.push(timeOfPiece((await text(near(variant.pathname, p.uri))).body, init) as number);
    return { status: 200, text: list.body.toString(), starts, pieces: read.pieces.slice(from) };
  }
  /** Only the list of pieces, as the player asks for it. */
  async function listAt(at: number, init: RequestInit = {}) {
    const url = play.url.replace(/LogeAt=[^&]*/, `LogeAt=${at}`).replace("master.m3u8", "main.m3u8");
    const got = await text(near("/", url), init);
    return { status: got.status, text: got.body.toString() };
  }
  const report = (event: "start" | "stop") =>
    h.post(
      `/api/items/${IDS.streamFilm}/progress`,
      {
        mediaSourceId: IDS.streamSource,
        playSessionId: play.playSessionId,
        positionTicks: 1e9,
        isPaused: false,
        method: "DirectStream",
        audioIndex: 1,
        subtitleIndex: -1,
        event,
      },
      cookie,
    );
  /** The play sessions Jellyfin was told to end. */
  const ended = () =>
    h.jf.calls.filter((c) => c.path === "/Videos/ActiveEncodings").map((c) => c.query.get("playSessionId"));
  /** Holds the next piece back until it is let go. */
  const hold = () => {
    let go = () => {};
    let begun = () => {};
    const [free, asked] = [new Promise<void>((r) => (go = r)), new Promise<void>((r) => (begun = r))];
    h.jf.state.onPiece = async () => {
      begun();
      await free;
      return undefined;
    };
    return { go, asked };
  };
  return { h, cookie, signInAgain, play, open, listAt, report, ended, hold };
}

/** No second of the film is missing or comes twice: each piece begins where the one before it ended. */
const whole = (starts: number[]) => {
  for (const [i, t] of starts.entries())
    if (i) expect(t, `after ${starts[i - 1]}`).toBe(KEYS.find((k) => k >= (starts[i - 1] as number) + 6) ?? t);
};

describe("a film that is only repacked", () => {
  it.each([0, 3, 8, 13, 61, 120, 250, 299.9, 333.3, 480, 590])("opened at %d s, the clock is right", async (at) => {
    const { open } = await opened();
    const r = await open(at);
    expect(r.pieces[0]?.start).toBeCloseTo(r.starts[0] as number, 5);
    expect(r.starts[0]).toBeLessThanOrEqual(at);
    whole(r.starts);
  });

  it("and after every jump, there and back, also where pieces lie already", async () => {
    const { open, h } = await opened();
    for (const at of [0, 300, 120, 90, 480, 130, 20, 301]) {
      const r = await open(at);
      expect(r.pieces[0]?.start, `at ${at}`).toBeCloseTo(r.starts[0] as number, 5);
      expect(r.starts[0], `at ${at}`).toBeLessThanOrEqual(at);
      whole(r.starts);
    }
    for (const [session, run] of h.jf.state.runs) expect(run.times, session).toBe(1);
  });

  it.each([5, 25, 120, 250, 333.3, 480, 595])(
    "opened at %d s with a lead, every piece on the way there is right",
    async (at) => {
      const { open, h } = await opened();
      for (const lead of [20, 12]) {
        const r = await open(at, 6, lead);
        expect(r.text).toContain(`#EXT-X-START:TIME-OFFSET=${at},PRECISE=YES`);
        const known = r.pieces.slice(0, 6).filter((p) => p.start <= at);
        expect(known.length).toBeGreaterThan(0);
        for (const [i, p] of known.entries()) expect(p.start).toBeCloseTo(r.starts[i] as number, 5);
        whole(r.starts);
      }
      for (const run of h.jf.state.runs.values()) expect(run.times).toBe(1);
    },
  );

  it("the same list, asked for twice, says the same and starts nothing", async () => {
    const { open, h } = await opened();
    await open(0);
    const [one, two] = [await open(250), await open(250)];
    expect(two.text).toBe(one.text);
    expect(h.jf.state.runs.size).toBe(2);
  });

  it("what was left behind is ended, and what is reported belongs to the one that runs", async () => {
    const { open, h, play, report, ended } = await opened();
    await open(0);
    await open(250);
    await open(100);
    const id = play.playSessionId;
    await vi.waitFor(() => expect(ended()).toEqual([id, `${id}-1`]));
    await report("start");
    await report("stop");
    const said = h.jf.calls.filter((c) => c.path.startsWith("/Sessions/Playing"));
    expect(said.map((c) => JSON.parse(c.body).PlaySessionId)).toEqual([`${id}-2`, `${id}-2`]);
    expect(ended().at(-1)).toBe(`${id}-2`);
  });

  it("the same person signs in again in another tab: what is ended and reported is the encoder that runs now", async () => {
    const { open, h, play, report, ended, signInAgain } = await opened();
    await open(0);
    await report("start");
    await signInAgain();
    await open(250);
    await open(100);
    await vi.waitFor(() => expect(ended()).toHaveLength(1));
    await report("stop");
    const stopped = h.jf.calls.filter((c) => c.path === "/Sessions/Playing/Stopped");
    expect(stopped.map((c) => JSON.parse(c.body).PlaySessionId)).toEqual([`${play.playSessionId}-1`]);
    expect(ended().at(-1)).toBe(`${play.playSessionId}-1`);
  });

  it("starts where /play was told to, and Jellyfin never hears of it", async () => {
    const { play, open, h } = await opened(250 * 1e7);
    expect(play.url).toMatch(/[?&]LogeAt=250$/);
    await open(250);
    for (const c of h.jf.calls) expect([...c.query.keys()].join(), c.path).not.toContain("Loge");
  });

  it("asked for twice at once, one encoder starts and both get its list", async () => {
    const { listAt, h, hold, ended } = await opened();
    await listAt(300);
    const { go, asked } = hold();
    // before 246, so that Jellyfin has to start again on the way
    const both = [listAt(247), listAt(247)];
    await asked;
    go();
    const [one, two] = await Promise.all(both);
    expect(one?.status).toBe(200);
    expect(two?.text).toBe(one?.text);
    for (const run of h.jf.state.runs.values()) expect(run.times).toBe(1);
    expect(new Set(ended()).size).toBe(ended().length);
  });

  it("when the first of two hangs up, the other still gets its list", async () => {
    const { listAt, hold } = await opened();
    const { go, asked } = hold();
    const away = new AbortController();
    const first = listAt(250, { signal: away.signal });
    await asked;
    const second = listAt(250);
    await new Promise((r) => setTimeout(r, 20));
    away.abort();
    go();
    expect((await first).status).not.toBe(200);
    expect((await second).status).toBe(200);
  });

  it("a stop while a piece is looked for starts nothing behind it", async () => {
    const { listAt, h, hold, report, ended, play } = await opened();
    const { go, asked } = hold();
    const late = listAt(250);
    await asked;
    await report("stop");
    go();
    expect((await late).status).toBe(404);
    expect(ended()).toEqual([play.playSessionId]);
    expect([...h.jf.state.runs.keys()]).toEqual([play.playSessionId]);
    // and a page that comes back begins with an encoder of its own
    expect((await listAt(250)).text).toMatch(new RegExp(`PlaySessionId=${play.playSessionId}-\\d`));
  });

  it("a jump while a piece is looked for ends that search", async () => {
    const { listAt, hold } = await opened();
    const { go, asked } = hold();
    const late = listAt(250);
    await asked;
    const now = listAt(400);
    await new Promise((r) => setTimeout(r, 20));
    go();
    expect((await late).status).toBe(404);
    expect((await now).status).toBe(200);
  });

  it("a piece that is refused leaves Jellyfin's list", async () => {
    const { open, h } = await opened();
    h.jf.state.onPiece = () => 500;
    const r = await open(250);
    expect(r.status).toBe(200);
    expect(r.pieces[0]?.start).toBe(246);
  });

  it("a server too busy for the piece is an answer, not a list that is wrong", async () => {
    const { listAt, h } = await opened(undefined, { patience: 150 });
    h.jf.state.onPiece = () => 503;
    expect((await listAt(250)).status).toBe(504);
    h.jf.state.onPiece = null;
    h.jf.state.stalls = true;
    expect((await listAt(250)).status).toBe(504);
  });

  it("a film that is converted keeps its address: its pieces are where they are listed", async () => {
    const { play } = await opened(250 * 1e7, { copied: false });
    expect(play.videoTranscode).toBe(true);
    expect(play.url).not.toContain("LogeAt");
  });
});

describe("the names of the encoders", () => {
  it("are kept apart by device: nobody ends or renames another's", () => {
    const runs = new Runs();
    runs.openedAt("tv", "film", 0);
    runs.openedAt("tv", "film", 90);
    expect(runs.openedAt("phone", "film", 5).over).toBeNull();
    expect(runs.ended("phone", "film")).toBe("film");
    expect(runs.id("tv", "film")).toBe("film-1");
    // and one device that opens many forgets only its own
    for (let i = 0; i < 100; i++) runs.openedAt("phone", `other${i}`, 0);
    expect(runs.id("tv", "film")).toBe("film-1");
  });

  it("a search that was overtaken gets no further encoder", () => {
    const runs = new Runs();
    const { run } = runs.openedAt("tv", "film", 10);
    const next = runs.again("tv", "film", run);
    expect(next?.id).toBe("film-1");
    expect(runs.again("tv", "film", run)).toBeNull();
    expect(runs.ended("tv", "film")).toBe("film-1");
    expect(next && runs.still("tv", "film", next)).toBeNull();
    expect(runs.openedAt("tv", "film", 10).over).toBeNull();
    expect(runs.id("tv", "film")).toBe("film-3");
  });
});
