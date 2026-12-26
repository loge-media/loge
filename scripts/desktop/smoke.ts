// End-to-end test of a built Loge Desktop, without Docker: the launcher, the panel, the real Jellyfin, AIOStreams and
// Gelato of the bundle, and a made-up stream add-on on this computer that serves a generated film. The unit tests fake
// the services; this is where they meet. Needs network: AIOStreams' metadata add-on is a public instance.
//
//   node scripts/desktop/smoke.ts [FOLDER|Loge.app]     default: dist/desktop/loge-desktop
//
// It works in a temporary folder and leaves an installed Loge Desktop alone. On Windows, FOLDER is the installed one
// (%LOCALAPPDATA%\\Programs\\Loge) or dist\\desktop\\windows\\Loge.
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { createServer as createNet } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CALL_OFF } from "../../src/desktop/calloff.ts";
import { helper, processes } from "../../src/desktop/proc-windows.ts";
import type {
  Home,
  ItemDetail,
  LibraryPage,
  PlayResponse,
  PublicConfig,
  SearchResult,
  Suggestions,
} from "../../src/player/contracts.ts";
import { buildProfile, MAX_BITRATE, readCaps } from "../../src/player/device-profile.ts";
import { TITLES } from "../../src/probe.ts";
import { startFixture } from "./fixture.ts";
import { licenceProblems } from "./licences.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const mac = process.platform === "darwin";
const win = process.platform === "win32";
const target = resolve(process.argv[2] ?? join(root, win ? "dist/desktop/windows/Loge" : "dist/desktop/loge-desktop"));
const folder = mac ? join(target, "Contents", "Resources") : target;
/** The command line: on Windows the bundle's Node with the launcher, as loge-desktop.cmd runs it. */
const [launcher = "", ...launcherArgs] = win
  ? [
      join(folder, "runtime", "node.exe"),
      "--disable-warning=ExperimentalWarning",
      join(folder, "app", "src", "desktop", "main.ts"),
    ]
  : [mac ? join(target, "Contents", "MacOS", "Loge") : join(folder, "loge-desktop")];
if (win) process.env.LOGE_DESKTOP_HELPER = join(folder, "runtime", "loge-helper.exe");
const work = realpathSync(mkdtempSync(join(tmpdir(), "loge-desktop-smoke-")));
// with a space, as in macOS' "Application Support"
const data = join(work, "user data");
const moved = join(work, "moved");
const env = {
  ...process.env,
  LOGE_DESKTOP_DATA: data,
  LOGE_DESKTOP_PRIVATE_ADDONS: "1",
  // a Loge that needs one of these from the computer is not self-contained
  PATH: win ? `${process.env.SystemRoot}\\System32` : "/usr/bin:/bin",
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
let n = 0;
const pass = (what: string) => console.log(`ok ${++n} - ${what} [${((Date.now() - t0) / 1000).toFixed(1)}s]`);
function check(cond: unknown, what: string, detail: unknown = ""): asserts cond {
  if (!cond) throw new Error(`${what}${detail === "" ? "" : `: ${JSON.stringify(detail)}`}`);
  pass(what);
}

const loge = (...args: string[]) => logeIn(data, ...args);
function logeIn(dir: string, ...args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((done) =>
    execFile(
      launcher,
      [...launcherArgs, ...args],
      { env: { ...env, LOGE_DESKTOP_DATA: dir }, timeout: 120_000 },
      (e, stdout, stderr) => done({ code: e ? Number(e.code ?? 1) : 0, out: `${stdout}${stderr}`.trim() }),
    ),
  );
}
interface Status {
  pid: number;
  url: string;
  services: Record<string, string>;
}
const status = async () => JSON.parse((await loge("status")).out) as Status;
const servicePid = (id: string) => Number(readFileSync(join(data, "run", `${id}.pid`), "utf8").split(" ")[0]);
const ports = () =>
  JSON.parse(readFileSync(join(data, "state.json"), "utf8"))["desktop.ports"] as {
    jellyfin: number;
    player: number;
    playerInternal: number;
  };
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Addresses this computer listens on for these processes. */
function listening(pids: number[]): string[] {
  if (win) {
    const own = new Set(pids.map(String));
    return ["TCP", "UDP"].flatMap((p) =>
      execFileSync("netstat", ["-ano", "-p", p], { encoding: "utf8" })
        .split("\n")
        .map((l) => l.trim().split(/\s+/))
        // TCP: Proto, local, remote, state (in the system's language), pid; a listener has no remote port. UDP has no state
        // and takes packets from anybody
        .filter((c) => c[0] === p && own.has(c[c.length - 1] ?? "") && (p === "UDP" || /:0$/.test(c[2] ?? "")))
        .map((c) => `${p.toLowerCase()} ${c[1]}`),
    );
  }
  if (mac) {
    if (!pids.length) return [];
    const ask = (...which: string[]) =>
      (
        spawnSync("/usr/sbin/lsof", ["-nP", "-a", "-p", pids.join(","), ...which, "-Fn"], { encoding: "utf8" })
          .stdout ?? ""
      )
        .split("\n")
        .filter((l) => l.startsWith("n"))
        .map((l) => l.slice(1));
    return [
      ...ask("-iTCP", "-sTCP:LISTEN").map((a) => `tcp ${a}`),
      // connected ones have both ends; "*:*" has no port yet, so nothing reaches it
      ...ask("-iUDP")
        .filter((a) => !a.includes("->") && a !== "*:*")
        .map((a) => `udp ${a}`),
    ];
  }
  const inodes = new Set<string>();
  for (const pid of pids)
    try {
      for (const fd of execFileSync("ls", [`/proc/${pid}/fd`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      })
        .trim()
        .split("\n"))
        try {
          const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
          if (m?.[1]) inodes.add(m[1]);
        } catch {}
    } catch {}
  const out: string[] = [];
  for (const f of ["tcp", "tcp6", "udp", "udp6"])
    for (const line of readFileSync(`/proc/net/${f}`, "utf8").trim().split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      // 0A: a TCP listener; 07: a UDP socket that is not connected, so it takes packets from anybody
      if (c[3] !== (f.startsWith("tcp") ? "0A" : "07") || !inodes.has(c[9] ?? "")) continue;
      out.push(`${f} ${c[1]}`);
    }
  return out;
}
const onlyLoopback = (l: string[]) => l.every((x) => / (0100007F|127\.0\.0\.1):/.test(x));

/** The panel's API as the page uses it: cookie from the ticket, token in a header. */
function client(url: string) {
  let cookie = "";
  let token = "";
  const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown) => {
    const r = await fetch(`${url}${path}`, {
      method,
      redirect: "manual",
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(token ? { "x-loge-token": token } : {}),
        origin: url,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    let j: unknown = text;
    try {
      j = JSON.parse(text);
    } catch {}
    return { status: r.status, body: j as T, headers: r.headers };
  };
  return {
    call,
    /** what a browser does on this address: it sends every port's cookies */
    give(more: string) {
      cookie = `${cookie}; ${more}`;
    },
    async signIn(open: string) {
      const ticket = new URLSearchParams(new URL(open).hash.slice(1)).get("ticket");
      const r = await call<{ apiToken: string }>("POST", "/api/desktop/session", { ticket });
      if (r.status !== 200) return r.status;
      cookie = r.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
      token = r.body.apiToken;
      return 200;
    },
    async run(kind: "apply" | "test") {
      const r = await call("POST", `/api/${kind}`);
      if (r.status !== 200) throw new Error(`${kind}: ${JSON.stringify(r.body)}`);
      for (;;) {
        const s = (await call<{ running: string | null; last: Run | null }>("GET", "/api/run")).body;
        if (!s.running && s.last?.kind === kind) return s.last;
        await sleep(300);
      }
    },
  };
}
interface Run {
  kind: string;
  failed: number;
  changed: number;
  seconds: number;
  results: { service: string; step: string; status: string; detail?: string }[];
  checks?: { name: string; ok: boolean }[];
}

async function main(): Promise<void> {
  const fixture = await startFixture(join(folder, "runtime", "ffmpeg", win ? "ffmpeg.exe" : "ffmpeg"), work);
  const seen = new Set<string>();
  let watching = true;
  const watcher = (async () => {
    while (watching) {
      try {
        const pids = win
          ? processes()
              .filter((p) => p.path.toLowerCase().startsWith(folder.toLowerCase()))
              .map((p) => p.pid)
          : execFileSync("ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8" })
              .split("\n")
              .filter((l) => l.includes(folder) || l.includes(work))
              .map((l) => Number(l.trim().split(" ")[0]));
        for (const x of listening(pids)) seen.add(x);
      } catch {}
      await sleep(150);
    }
  })();

  // something else already has the usual port of the panel
  const squatter = createNet();
  await new Promise<void>((r) => {
    squatter.once("error", () => r());
    squatter.listen(28080, "127.0.0.1", () => r());
  });

  try {
    // ---------------------------------------------------------------- licences
    const platform = `${mac ? "macos" : win ? "windows" : "linux"}-${process.arch}`;
    const pinned = (f: string) => JSON.parse(readFileSync(join(root, "scripts/desktop", f), "utf8"));
    const inside = Object.keys(pinned("components.json")[platform]).filter(
      (c) => c !== "gelato" || existsSync(join(folder, "runtime", "gelato")),
    );
    const unlicensed = licenceProblems(folder, inside, pinned("npm-sources.json"));
    check(unlicensed.length === 0, "the licences of everything in the package are in it", unlicensed);

    // ---------------------------------------------------------------- before the first start
    const before = await loge("stop");
    check(
      before.code === 0 && before.out.includes("not running") && !existsSync(data),
      "stop before the first start makes no data folder (the uninstaller asks it)",
      before,
    );

    // ---------------------------------------------------------------- the Mac's window quits while Loge starts
    for (const [when, begun] of win
      ? []
      : ([
          ["at once", async () => true],
          ["once Loge is there", async (dir: string) => (await logeIn(dir, "status")).code === 0],
        ] as const)) {
      const dir = join(work, `called off ${when}`);
      const window = spawn(launcher, [...launcherArgs, "start", "--window"], {
        env: { ...env, LOGE_DESKTOP_DATA: dir },
        stdio: ["pipe", "pipe", "inherit"],
      });
      let answer = "";
      window.stdout.on("data", (d) => {
        answer += d;
      });
      const ended = new Promise((r) => window.once("close", r));
      const t = Date.now();
      while (!(await begun(dir)) && Date.now() - t < 30_000) await sleep(20);
      // it may have answered and ended a moment ago; then the window stops its Loge as after any start
      window.stdin.on("error", () => {});
      window.stdin.write(CALL_OFF);
      await ended;
      const after = await logeIn(dir, "status");
      // only a launcher that has answered leaves its Loge to the window
      const stopped = after.code === 3 || (answer.includes('"pid"') && (await logeIn(dir, "stop")).code === 0);
      const left = execFileSync("ps", ["-A", "-ww", "-o", "args="], { encoding: "utf8" })
        .split("\n")
        .filter((l) => l.includes(dir));
      check(stopped && !left.length, `a start is called off ${when}`, { after, answer, left });
    }

    // ---------------------------------------------------------------- start, one instance, sign-in
    const starts = await Promise.all([loge("start", "--no-browser"), loge("start", "--no-browser")]);
    check(
      starts.every((s) => s.code === 0 && s.out.includes("#ticket=")),
      "two starts at once both open the same Loge",
      starts,
    );
    const st = await status();
    check(new URL(st.url).port !== "28080", "a taken port is stepped around", st.url);
    check(
      starts.every((s) => s.out.startsWith(`${st.url}/`)),
      "both got the address of the one instance",
    );
    const ui = client(st.url);
    check((await ui.call("GET", "/api/config")).status === 401, "the panel is closed without a ticket");
    check((await ui.signIn(`${st.url}/open#ticket=nope`)) === 403, "a made-up ticket is refused");
    check((await ui.signIn(starts[0]?.out ?? "")) === 200, "the launcher's ticket signs in");
    check((await client(st.url).signIn(starts[0]?.out ?? "")) === 403, "a ticket works once");
    const evil = await fetch(`${st.url}/api/state`, { headers: { host: "evil.example" } }).catch(() => undefined);
    // fetch may not set Host: ask over a plain socket, too
    const raw = execFileSync("curl", [
      "-s",
      "-o",
      win ? "NUL" : "/dev/null",
      "-w",
      "%{http_code}",
      "-H",
      "Host: evil.example",
      `${st.url}/api/state`,
    ]);
    check(evil && raw.toString() === "421", "another host name is refused (DNS rebinding)", raw.toString());

    // ---------------------------------------------------------------- one Loge per folder, Jellyfin's account
    const link = join(work, "link");
    // Windows: a junction, which needs no privilege
    symlinkSync(data, link, win ? "junction" : undefined);
    const aliased = await logeIn(link, "start", "--no-browser");
    check(
      aliased.out.startsWith(`${st.url}/`),
      "another path to the same data folder opens the same Loge",
      aliased.out,
    );
    const elsewhere = spawnSync(launcher, [...launcherArgs, "status"], {
      env: { ...env, XDG_RUNTIME_DIR: "", TMPDIR: work, TEMP: work },
    });
    check(elsewhere.status === 0, "a launcher from another session finds it", String(elsewhere.stdout));
    const jfUrl = `http://127.0.0.1:${ports().jellyfin}`;
    await until("Jellyfin's own setup is closed before the first Apply", async () => {
      const r = await fetch(`${jfUrl}/System/Info/Public`);
      return ((await r.json()) as { StartupWizardCompleted: boolean }).StartupWizardCompleted;
    });

    // ---------------------------------------------------------------- setup
    const saved = await ui.call<{ valid: boolean }>("PUT", "/api/config", {
      locale: { language: "de", country: "CH" },
      sources: {
        indexers: [],
        streamAddons: [
          {
            type: "custom",
            options: {
              name: "Loge fixture",
              manifestUrl: `${fixture.url}/manifest.json`,
            },
          },
        ],
      },
    });
    check(saved.status === 200 && saved.body.valid, "the sources are saved", saved.body);
    check(
      (await ui.call("PUT", "/api/config", { access: { mode: "ports" } })).status === 400,
      "a section of the server edition cannot be changed",
    );
    const first = await ui.run("apply");
    check(
      first.failed === 0 && first.changed > 0,
      `first Apply (${first.changed} changes, ${first.seconds.toFixed(0)} s)`,
      first.results,
    );
    const second = await ui.run("apply");
    check(
      second.failed === 0 && second.changed === 0,
      "second Apply changes nothing",
      second.results.filter((r) => r.status !== "ok"),
    );
    const test = await ui.run("test");
    check(test.failed === 0, "the final test passes", test.checks);

    // ---------------------------------------------------------------- watch: Loge's own player
    const watch = await ui.call<{ url?: string; waits?: string }>("POST", "/api/desktop/watch", {});
    const there = new URL(watch.body.url ?? "http://nowhere");
    const player = `http://127.0.0.1:${ports().player}`;
    check(there.origin === player && there.pathname === "/auth/handoff", "Watch leads to Loge's player", watch.body);
    const page = await (await fetch(there)).text();
    check(
      page.includes('data-edition="desktop"') && page.includes(`data-panel="${st.url}"`) && page.includes("/assets/"),
      "the player's pages are there and know the way back",
      page.slice(0, 300),
    );
    let pCookie = "";
    const play = async <T>(method: string, path: string, body?: unknown) => {
      const r = await fetch(new URL(path, player), {
        method,
        headers: {
          ...(pCookie ? { cookie: pCookie } : {}),
          origin: player,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await r.text();
      const j = text.startsWith("{") ? (JSON.parse(text) as T) : ({} as T);
      return { status: r.status, body: j, text, cookies: r.headers.getSetCookie() };
    };
    check((await play("GET", "/api/home")).status === 401, "the player is closed without a session");
    const handed = { code: new URLSearchParams(there.hash.slice(1)).get("code") };
    const signedIn = await play<{ name: string; panelUrl: string | null }>("POST", "/api/auth/handoff", handed);
    pCookie = (signedIn.cookies[0] ?? "").split(";")[0] ?? "";
    check(signedIn.status === 200 && pCookie, "the code signs in to the player", signedIn.body);
    const twice = await play("POST", "/api/auth/handoff", handed);
    check(twice.status === 401, "the code works once", twice.status);
    ui.give(pCookie);
    const known = await ui.call<{ url?: string }>("POST", "/api/desktop/watch", {});
    check(known.body.url === `${player}/`, "Watch goes straight to a player that is signed in", known.body);
    const pc = (await play<PublicConfig>("GET", "/api/config")).body;
    check(
      pc.features.join() === "films,series,streaming" && pc.language.ui === "de",
      "the player offers films and series, no requests, in the language chosen",
      pc,
    );
    const evilHost = execFileSync("curl", [
      ...["-s", "-o", win ? "NUL" : "/dev/null", "-w", "%{http_code}", "-H", "Host: evil.example"],
      `${player}/api/config`,
    ]);
    check(evilHost.toString() === "421", "the player refuses another host name", evilHost.toString());
    const inner = await fetch(`http://127.0.0.1:${ports().playerInternal}/internal/config`);
    check(inner.status === 401, "its inner door is closed without Loge's token", inner.status);

    // the start page of an empty library is filled from the catalogue, which puts nothing into Jellyfin
    let more = (await play<Suggestions>("GET", "/api/suggestions")).body;
    for (let n = 0; n < 20 && (more.pending || !more.films?.length); n++) {
      await new Promise((r) => setTimeout(r, 1500));
      more = (await play<Suggestions>("GET", "/api/suggestions")).body;
    }
    check(more.films?.length > 5 && more.series?.length > 5, "an empty start page suggests films and series", more);
    const picked = more.films[0];
    const found = await play<{ id: string }>("GET", `/api/suggestions/open/film/${picked?.tmdbId}`);
    check(found.status === 200 && found.body.id, "a suggested film leads to its page", { picked, found });
    const art = await fetch(`${player}${picked?.poster}`, { headers: { cookie: pCookie } });
    check(art.status === 200, "its poster comes through the player", art.status);
    await art.body?.cancel();
    const shelf = (await play<LibraryPage>("GET", "/api/library/films")).body;
    check(shelf.total === 0, "suggestions leave the library empty", shelf);

    // a public-domain film the metadata add-on knows; its stream is the fixture's
    const title = TITLES[1] as (typeof TITLES)[number];
    // at the first try, as a person would
    const hits = (await play<SearchResult>("GET", `/api/search?q=${encodeURIComponent(title.name)}`)).body;
    const hit = [...(hits.library ?? []), ...(hits.catalog ?? [])].find((i) => i.year === title.year);
    check(hit, "the player finds a film by its name", hits);
    const item = (await play<ItemDetail>("GET", `/api/items/${hit.id}`)).body;
    const version = item.versions?.[0];
    check(version, "the film has a version to play", item);
    const caps = readCaps({
      userAgent: "Mozilla/5.0 Chrome/140.0 Safari/537.36",
      canPlayType: (t) => (/avc1|mp4a|mpegurl/.test(t) ? "probably" : ""),
      mse: true,
      hdrDisplay: false,
      screen: { width: 1440, height: 900, dpr: 1 },
      coarsePointer: false,
    });
    const ask = (more: object) => ({
      mediaSourceId: version.id,
      subtitleIndex: -1,
      profile: buildProfile(caps, MAX_BITRATE),
      maxBitrate: MAX_BITRATE,
      ...more,
    });
    const opened = await play<PlayResponse>("POST", `/api/items/${item.id}/play`, ask({}));
    const got = opened.body;
    check(opened.status === 200 && got.url, `the film opens (${got.method})`, opened);
    check(
      got.audio.map((a) => a.language).join() === "en,de" && got.subtitles.some((s) => s.language === "en" && s.url),
      "with its audio tracks and subtitles",
      got,
    );
    const words = got.subtitles.find((s) => s.url);
    const vtt = await play("GET", words?.url ?? "/none");
    check(vtt.text.startsWith("WEBVTT") && vtt.text.includes("Line 3"), "the subtitles come as text", vtt.text);
    /** What the video element would load: the file, or the first piece of the stream. */
    const media = async (url: string, hls: boolean) => {
      let at = new URL(url, player);
      for (let i = 0; hls && i < 3; i++) {
        const text = await (await fetch(at, { headers: { cookie: pCookie } })).text();
        const next = /URI="([^"]+)"/.exec(text)?.[1] ?? text.split("\n").find((l) => l && !l.startsWith("#"));
        if (!next) throw new Error(`no entry in ${at.pathname}: ${text.slice(0, 300)}`);
        at = new URL(next, at);
        if (!at.pathname.endsWith(".m3u8")) break;
      }
      const r = await fetch(at, { headers: { cookie: pCookie, ...(hls ? {} : { range: "bytes=100000-199999" }) } });
      return { status: r.status, size: (await r.arrayBuffer()).byteLength, path: at.pathname };
    };
    const piece = await media(got.url, got.hls);
    check([200, 206].includes(piece.status) && piece.size > 1000, "its picture arrives, from the middle, too", piece);
    const german = got.audio.find((a) => a.language === "de")?.index;
    const dub = (await play<PlayResponse>("POST", `/api/items/${item.id}/play`, ask({ audioIndex: german }))).body;
    const dubbed = await media(dub.url, dub.hls);
    // not the file as it is: a browser would play the first track of it
    check(
      dub.audioIndex === german && dub.hls && !dub.videoTranscode && dubbed.status < 300 && dubbed.size > 100,
      `the other audio track plays (${dub.method})`,
      { dub, dubbed },
    );
    const report = (event: string, seconds: number) =>
      play("POST", `/api/items/${item.id}/progress`, {
        event,
        mediaSourceId: dub.mediaSourceId,
        playSessionId: dub.playSessionId,
        positionTicks: seconds * 10_000_000,
        isPaused: false,
        method: dub.method,
        audioIndex: dub.audioIndex,
        subtitleIndex: -1,
      });
    await report("start", 0);
    // more than 5 % of the film (94 minutes, whatever the file says): Jellyfin remembers nothing before that
    await report("progress", 295);
    await report("stop", 295);
    const resumes = async () => {
      const h = (await play<Home>("GET", "/api/home")).body;
      return !!h.resume?.some((i) => i.id === item.id && (i.progress ?? 0) > 0);
    };
    await until("the film is offered to go on watching", resumes);

    // ---------------------------------------------------------------- Jellyfin's own page ("Open")
    const jfOpen = await ui.call("GET", "/api/open/jellyfin");
    const to = new URL(jfOpen.headers.get("location") ?? "");
    check(jfOpen.status === 302 && to.pathname === "/web/loge-signin.html", "Open leads to the sign-in page", to.href);
    check((await fetch(to)).status === 200, "Jellyfin serves the sign-in page");
    const code = new URLSearchParams(to.hash.slice(1)).get("code");
    const signin = (origin: string) =>
      fetch(`${st.url}/.loge/signin`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ code, deviceId: "smoke-device-0001", deviceName: "Smoke" }),
      });
    check((await signin("http://evil.example")).status === 403, "another page cannot take the session");
    const session = (await (await signin(to.origin)).json()) as { AccessToken?: string; User?: { Id: string } };
    const jfToken = session.AccessToken ?? (session as { accessToken?: string }).accessToken;
    check(jfToken, "the browser gets a Jellyfin session", Object.keys(session));
    const jf = to.origin;
    const auth = {
      Authorization: `MediaBrowser Client="Smoke", Device="Smoke", DeviceId="smoke-device-0001", Version="1", Token="${jfToken}"`,
    };
    const get = async <T>(path: string, body?: unknown): Promise<T> => {
      const r = await fetch(`${jf}${path}`, {
        headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
      return (await r.json()) as T;
    };
    const me = await get<{ Id: string }>("/Users/Me");
    const conf = await get<Record<string, string>>("/System/Configuration");
    check(
      conf.PreferredMetadataLanguage === "de" && conf.MetadataCountryCode === "CH",
      "Jellyfin has the language chosen after its account was made",
    );
    const search = async () =>
      (
        await get<{ Items: { Id: string; ProductionYear?: number }[] }>(
          `/Items?${new URLSearchParams({ userId: me.Id, searchTerm: title.name, IncludeItemTypes: "Movie", Recursive: "true", Limit: "10" })}`,
        )
      ).Items.find((i) => i.ProductionYear === title.year);
    // at the first try: Jellyfin's web app keeps an empty answer
    const film = await search();
    check(film, "a film is found by its name");
    interface Source {
      Id: string;
      TranscodingUrl?: string;
      Name: string;
    }
    const info = await get<{ MediaSources: Source[]; PlaySessionId: string }>(
      `/Items/${film.Id}/PlaybackInfo?userId=${me.Id}`,
      {
        UserId: me.Id,
        EnableDirectPlay: false,
        EnableDirectStream: false,
        DeviceProfile: {
          MaxStreamingBitrate: 2_000_000,
          DirectPlayProfiles: [],
          TranscodingProfiles: [
            {
              Type: "Video",
              Container: "ts",
              Protocol: "hls",
              VideoCodec: "h264",
              AudioCodec: "aac",
              Context: "Streaming",
              MaxAudioChannels: "2",
            },
          ],
        },
      },
    );
    const src = info.MediaSources.find((s) => s.TranscodingUrl);
    check(src?.TranscodingUrl, "the film has a stream", info.MediaSources);
    const direct = await fetch(`${jf}/Videos/${film.Id}/stream?static=true&mediaSourceId=${src.Id}`, { headers: auth });
    const bytes = Buffer.from(await direct.arrayBuffer());
    check(bytes.equals(fixture.film), `direct play delivers the film (${bytes.length} bytes)`, direct.status);
    const lines = async (u: string) => {
      const r = await fetch(u, { headers: auth });
      if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`);
      return (await r.text()).split("\n").filter((l) => l && !l.startsWith("#"));
    };
    const master = new URL(src.TranscodingUrl, jf).href;
    const variant = new URL((await lines(master))[0] ?? "", master).href;
    const segment = new URL((await lines(variant))[0] ?? "", variant).href;
    const seg = await fetch(segment, { headers: auth });
    const ts = Buffer.from(await seg.arrayBuffer());
    check(seg.ok && ts[0] === 0x47, `transcoding delivers a segment (${ts.length} bytes)`, seg.status);

    // ---------------------------------------------------------------- one service restarted
    const [jf0, aio0] = [servicePid("jellyfin"), servicePid("aiostreams")];
    const rs = await ui.call("POST", "/api/services/jellyfin/restart");
    check(
      rs.status === 200 && servicePid("jellyfin") !== jf0 && !alive(jf0) && alive(aio0) && alive(st.pid),
      "restarting Jellyfin leaves AIOStreams and Loge running",
      rs,
    );
    await until("Jellyfin answers after its restart", async () => (await status()).services.jellyfin === "running");

    // ---------------------------------------------------------------- crashes
    const jf1 = servicePid("jellyfin");
    process.kill(jf1, "SIGKILL");
    await until("Jellyfin comes back after a crash", async () => {
      const s = await status();
      return s.services.jellyfin === "running" && servicePid("jellyfin") !== jf1;
    });
    const pl1 = servicePid("player");
    process.kill(pl1, "SIGKILL");
    await until("the player comes back after a crash, still signed in", async () => {
      const s = await status();
      return (
        s.services.player === "running" &&
        servicePid("player") !== pl1 &&
        (await play("GET", "/api/auth/me")).status === 200
      );
    });
    const old = ["jellyfin", "aiostreams", "player"].map(servicePid);
    process.kill(st.pid, "SIGKILL");
    await sleep(300);
    if (win) {
      // Node puts what it starts into a job of its own, which Windows ends with it
      await until("a killed Loge takes its services with it", async () => !old.some(alive), 10_000);
    } else check(old.every(alive), "a killed Loge leaves its services (what the next start must handle)");
    const again = await loge("start", "--no-browser");
    check(again.code === 0 && !old.some(alive), "the next start ends them and runs", again.out);

    // ---------------------------------------------------------------- restart, persistence
    check((await ui.call("GET", "/api/config")).status === 200, "the browser is still signed in after a crash");
    const re = await loge("restart", "--no-browser");
    const st2 = await status();
    check(re.code === 0 && st2.url === st.url && st2.pid !== st.pid, "restart keeps the address", re.out);
    await until("all services run after the restart", async () =>
      Object.values((await status()).services).every((s) => s === "running"),
    );
    const third = await ui.run("apply");
    check(
      third.failed === 0 && third.changed === 0,
      "an Apply after the restart changes nothing",
      third.results.filter((r) => r.status !== "ok"),
    );
    check((await get<{ Id: string }>("/Users/Me")).Id === me.Id, "the Jellyfin session outlives the restart");
    check((await resumes()) && (await play("GET", "/api/auth/me")).status === 200, "and so does the player's");
    check(
      win ? helper("private", data) !== undefined : (statSync(data).mode & 0o077) === 0,
      "nobody else can read the data folder",
    );

    // ---------------------------------------------------------------- the window stops its own Loge only (#86)
    for (const other of [
      ["--version", "0.0.0-another", "--pid", String(st2.pid)],
      ["--pid", "1"],
    ]) {
      const kept = await loge("stop", ...other);
      check(
        kept.code === 0 && kept.out.includes("Another Loge") && alive(st2.pid) && (await status()).pid === st2.pid,
        `stop ${other.join(" ")} leaves the Loge that runs alone`,
        kept,
      );
    }

    // ---------------------------------------------------------------- quit
    const pids = [st2.pid, ...["jellyfin", "aiostreams", "player"].map(servicePid)];
    check((await ui.call("POST", "/api/desktop/quit", {})).status === 200, "Quit in the panel is accepted");
    await until("nothing is left running", async () => !pids.some(alive));
    check((await loge("status")).code === 3, "status says it is not running");
    check((await loge("stop")).code === 0, "stop without a running Loge is fine");

    // ---------------------------------------------------------------- stop and start in each other's way
    const early = loge("start", "--no-browser");
    await until("a Loge that has just been started answers", async () => !!(await status()).pid, 10_000);
    const young = (await status()).pid;
    check((await loge("stop")).code === 0 && !alive(young), "stop during the start ends it");
    await early;
    await loge("start", "--no-browser");
    const leaving = (await status()).pid;
    // the start must come after Loge has heard the stop: on a slow computer that takes the command longer than a fixed wait
    const stops = () => readFileSync(join(data, "logs", "loge.log"), "utf8").split(/ stopping\r?\n/).length;
    const heard = stops();
    const stopping = loge("stop");
    await until("the stop has arrived", async () => stops() > heard, 10_000);
    const next = await loge("start", "--no-browser");
    await stopping;
    check(next.code === 0 && (await status()).pid !== leaving, "start during the stop waits and starts anew", next.out);

    const began = Date.now();
    const both = await Promise.all([loge("stop"), loge("start", "--no-browser")]);
    check(
      both.every((x) => x.code === 0) && Date.now() - began < 25_000,
      "stop and start at the same moment both end well",
      both,
    );

    // ---------------------------------------------------------------- the data folder moves
    await loge("stop");
    await moveAway(data, moved);
    await logeIn(moved, "start", "--no-browser");
    const ui2 = client(st.url);
    const back = await logeIn(moved, "start", "--no-browser");
    check((await ui2.signIn(back.out)) === 200, "a moved data folder opens", back.out);
    await until("it is wired again on its own", async () => {
      const r = (await ui2.call<{ running: string | null; last: Run | null }>("GET", "/api/run")).body;
      return !r.running && r.last?.kind === "apply" && r.last.failed === 0 && r.last.changed > 0;
    });
    const places = await get<{ Locations: string[] }[]>("/Library/VirtualFolders");
    check(
      places.flatMap((p) => p.Locations).every((l) => !l.startsWith(`${data}/`)),
      "no library points to the old place",
      places,
    );
    check(await search(), "the film is found there, too");
    // Jellyfin's scan takes it out of the old place's library first and puts it back in the new one's
    await until("and still offered to go on watching", resumes);
    const calm = await ui2.run("apply");
    check(
      calm.failed === 0 && calm.changed === 0,
      "and another Apply changes nothing",
      calm.results.filter((r) => r.status !== "ok"),
    );
    await logeIn(moved, "stop");
    check(seen.size >= 3 && onlyLoopback([...seen]), "every address it listened on was 127.0.0.1", [...seen]);
    console.log(`1..${n}`);
  } finally {
    watching = false;
    await watcher;
    squatter.close();
    fixture.close();
  }
}

/** Windows' virus scanner may hold a file of it for a moment after the processes are gone. */
async function moveAway(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++)
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if (!win || i > 50) throw e;
      await sleep(200);
    }
}

async function until(what: string, fn: () => Promise<boolean>, ms = 45_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await fn().catch(() => false)) return pass(what);
    await sleep(200);
  }
  throw new Error(`timed out: ${what}`);
}

let failed = false;
try {
  await main();
} catch (e) {
  failed = true;
  console.error(`\nFAILED: ${(e as Error).message}`);
  for (const f of ["loge", "jellyfin", "aiostreams", "player"])
    try {
      console.error(
        `--- ${f}.log\n${readFileSync(join(existsSync(moved) ? moved : data, "logs", `${f}.log`), "utf8")
          .split("\n")
          .slice(-25)
          .join("\n")}`,
      );
    } catch {}
} finally {
  await loge("stop");
  if (existsSync(moved)) await logeIn(moved, "stop");
  if (failed && process.env.KEEP) console.error(`kept: ${work}`);
  else rmSync(work, { recursive: true, force: true, maxRetries: 20 });
}
process.exit(failed ? 1 : 0);
