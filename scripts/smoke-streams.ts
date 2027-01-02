// Which of the user's own files does the real AIOStreams list for a film, and where? Runs the pinned image with the
// config Loge writes (src/wire/aiostreams.ts) and two made-up add-ons: one for the user's account, one public. Film
// titles and years come from here too, so nothing is asked on the internet and no debrid account is needed.
//
//   node scripts/smoke-streams.ts [image]
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config.ts";
import { DtoSchema, toVersions } from "../src/player/jellyfin-map.ts";
import { buildConfig } from "../src/wire/aiostreams.ts";
import { isOwnFiles } from "../src/wire/own-files.ts";
import { containerEnded, freePort, waitForStart } from "./smoke-container.ts";

/**
 * first: listed like any other stream (here: before the public one, it is bigger)
 * year:  listed after the public ones, and also when there is nothing else
 * maybe: as "year", but Loge's player takes it for a file that may be another film and does not start it by itself
 * last:  as "maybe", but not listed when there is nothing else
 * gone:  not listed
 */
type Place = "first" | "year" | "maybe" | "last" | "gone";
interface Film {
  title: string;
  year: number;
  /** AIOStreams cannot look the film up. */
  unknown?: true;
  /** File name, or "folder/file name" → place. */
  files: Record<string, Place>;
}

const FILMS: Film[] = [
  {
    title: "Harbor",
    year: 2003,
    files: {
      "Harbor.2003.1080p.WEB-DL.mkv": "first",
      "Harbor (2003) [1080p].mkv": "first",
      "Harbor.2004.1080p.BluRay.mkv": "first", // a year off
      "Harbor.2003.Extended.1080p.mkv": "first",
      "Harbor.2003.1080p.BluRay/grp-harbor.mkv": "first", // the folder says it
      "Harbor.Trilogy.2003-2007.1080p/Harbor.2003.1080p.mkv": "first",
      // sequels: number, Roman number, part, chapter, subtitle
      "Harbor.2.2004.1080p.mkv": "gone",
      "Harbor.2.2006.1080p.mkv": "gone",
      "Harbor.2.1080p.mkv": "gone",
      "Harbor.II.2004.1080p.mkv": "gone",
      "Harbor.III.1080p.mkv": "gone",
      "Harbor.Part.Two.2004.1080p.mkv": "gone",
      "Harbor.Part.II.1080p.mkv": "gone",
      "Harbor Chapter 2 (2004) 1080p.mkv": "gone",
      "Harbor.Low.Tide.2006.1080p.mkv": "gone",
      "Harbor.Low.Tide.2004.1080p.mkv": "last",
      "Harbor.Trilogy.2003-2007.1080p/Harbor.2.2005.1080p.mkv": "gone",
      "Harbor.Trilogy.2003-2007.1080p/Harbor.Low.Tide.1080p.mkv": "last",
      // the remake
      "Harbor.2021.1080p.mkv": "gone",
      // a word before the year; a translated name, which could as well be another film of that year
      "Harbor.German.2003.1080p.mkv": "year",
      "Der.Hafen.2003.German.1080p.mkv": "maybe",
      "Der.Hafen.2004.German.1080p.mkv": "maybe", // often the year it came to that country
      // the first part of several, an own year for a new cut
      "Harbor.1.2003.1080p.mkv": "year",
      "Harbor.Chapter.One.2003.1080p.mkv": "year",
      "Harbor.2003.Remastered.2019.1080p.mkv": "first",
      "Harbor.Directors.Cut.2015.1080p.mkv": "last",
      // the film's year, but something is off
      "Harbor.Lights.2003.1080p.mkv": "maybe",
      "Harbor.Part.Two.2003.1080p.mkv": "last",
      "Der.Hafen.2.2003.1080p.mkv": "last",
      "Harbor.Collection.2003.1080p/disc-b.mkv": "last",
      // no year
      "Harbor.1080p.WEB-DL.mkv": "last",
      "grp-harbor.1080p.mkv": "last",
    },
  },
  {
    title: "Harbor",
    year: 2021,
    files: { "Harbor.2021.1080p.mkv": "first", "Harbor.2003.1080p.mkv": "gone" },
  },
  {
    title: "Harbor 2",
    year: 2006,
    files: {
      "Harbor.2.2006.1080p.mkv": "first",
      "Harbor.II.2006.1080p.mkv": "year",
      "Harbor.2003.1080p.mkv": "gone",
      "Harbor.3.2009.1080p.mkv": "gone",
      "Harbor.3.1080p.mkv": "last",
      "Harbor.Part.1.2006.1080p.mkv": "last",
    },
  },
  {
    // two parts in one year
    title: "Harbor: Vol. I",
    year: 2003,
    files: {
      "Harbor.Vol.I.2003.1080p.mkv": "year",
      "Harbor.Volume.1.2003.1080p.mkv": "year",
      "Harbor.2003.1080p.mkv": "year",
      "Harbor.Vol.II.2003.1080p.mkv": "last",
      "Harbor.Volume.2.2004.1080p.mkv": "gone",
    },
  },
  {
    title: "Harbor: Low Tide",
    year: 2003,
    files: { "Harbor.High.Tide.2003.1080p.mkv": "maybe", "Harbor.High.Tide.2004.1080p.mkv": "last" },
  },
  {
    title: "Harbor",
    year: 2003,
    unknown: true,
    files: { "Harbor.2003.1080p.mkv": "last", "Harbor.2.2006.1080p.mkv": "last" },
  },
  {
    title: "Harbor 2049",
    year: 2017,
    files: {
      "Harbor.2049.2017.1080p.mkv": "first",
      "Harbor.2049.1080p.mkv": "last",
      "Harbor.1982.1080p.mkv": "last", // a title with a year: no year is held against a file
    },
  },
  {
    // AIOStreams reads a name that is only a number as an episode
    title: "1934",
    year: 2019,
    files: { "1934.2019.1080p.mkv": "first", "1934.1080p.mkv": "gone" },
  },
  {
    title: "Harbor: Low Tide",
    year: 2006,
    files: { "Harbor.Low.Tide.2006.1080p.mkv": "year", "Harbor.Low.Tide.1080p.mkv": "last" },
  },
];
const PUBLIC = "Public.Release.1080p.mkv";

const EPISODES: Record<string, boolean> = {
  "Harbor.Watch.S01E03.1080p.mkv": true,
  "Harbor.Watch.S01E04.1080p.mkv": false,
  "Harbor.Watch.S01.1080p.mkv": false,
  "Harbor.Watch.1080p.mkv": false,
};

/** One question to AIOStreams: a film (or episode 3 of the series), an own file, and what the public add-on finds. */
interface Question {
  title: string;
  /** Data rates in Mbit/s, by file name. The film is 100 minutes long. */
  rates?: Record<string, number>;
  year: number;
  unknown?: true;
  file?: string;
  others: string[];
}
/** Each has an id of its own: AIOStreams keeps the add-ons' answers for a while. */
const questions: Question[] = [];

const stream = (path: string, size: number) => {
  const [filename, folderName] = path.split("/").reverse() as [string, string?];
  return {
    name: "Fake 1080p",
    description: filename,
    url: `https://files.example.org/${encodeURIComponent(path)}`,
    behaviorHints: { filename, videoSize: size, ...(folderName ? { folderName } : {}) },
  };
};

const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
  const send = (body: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (path.endsWith("/manifest.json"))
    return send({
      id: `org.example.${path.split("/")[1]}`,
      version: "1.0.0",
      name: path.split("/")[1],
      description: "",
      resources: ["stream"],
      types: ["movie", "series"],
      idPrefixes: ["tt"],
      catalogs: [],
    });
  const id = /tt9\d+/.exec(path)?.[0] ?? "";
  const q = questions[Number(id.slice(3))];
  if (!q) return send({}, 404);
  if (path.startsWith("/meta/") && !q.unknown) {
    const year = String(q.year);
    return send({ meta: { id, type: path.split("/")[2], name: q.title, year, releaseInfo: year, runtime: "100 min" } });
  }
  if (path.startsWith("/own/")) return send({ streams: q.file ? [stream(q.file, 5e9)] : [] });
  if (path.startsWith("/public/"))
    return send({ streams: q.others.map((f) => stream(f, q.rates?.[f] ? q.rates[f] * 7.5e8 : 3e9)) });
  send({}, 404);
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const fake = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const versions = JSON.parse(readFileSync(new URL("../versions.json", import.meta.url), "utf8"));
const image = process.argv[2] ?? versions.images?.aiostreams ?? versions.services?.aiostreams;
const port = await freePort();
const api = `http://127.0.0.1:${port}`;
/** Hosts AIOStreams asks while it starts or looks a film up, sent to the fake above. */
const MAPPED = [
  "https://v3-cinemeta.strem.io",
  "https://v3.sg.media-imdb.com",
  "https://raw.githubusercontent.com",
  "https://services.sonarr.tv",
];
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
// Without --rm: a container that ends by itself keeps its log until the cleanup below has shown it.
const container = docker(
  ...["run", "-d", "--network", "host"],
  ...["-e", `PORT=${port}`, "-e", `BASE_URL=${api}`, "-e", `SECRET_KEY=${randomBytes(32).toString("hex")}`],
  ...["-e", "DATABASE_URI=sqlite:///tmp/smoke.sqlite", "-e", "LOG_LEVEL=info", "-e", "DISABLE_RATE_LIMITS=true"],
  // It loads its data sets before it answers at all, each with a long timeout, so a slow host would hold up the start
  // (#219). None of the films here is anime: no anime database, as Loge Desktop runs it then.
  ...["-e", "ANIME_DB_LEVEL_OF_DETAIL=none"],
  // film titles and years: from here; the ID and scene mapping lists get a quick 404 from here
  ...["-e", `REQUEST_URL_MAPPINGS=${JSON.stringify(Object.fromEntries(MAPPED.map((origin) => [origin, fake])))}`],
  // and what still goes there past the mappings is refused at once instead of hanging
  ...["--add-host", "raw.githubusercontent.com:127.0.0.1"],
  image,
);
const remove = () => {
  try {
    docker("rm", "-f", container);
  } catch (e) {
    console.log(`could not remove the container: ${(e as Error).message}`);
  }
};
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    remove();
    process.exit(1);
  });

const START_WAIT = 180_000;
let failed = 0;
const check = (ok: boolean, what: string) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};
// biome-ignore lint/suspicious/noExplicitAny: answers of a service under test
const get = async (path: string, init?: RequestInit): Promise<any> => {
  const r = await fetch(api + path, { ...init, signal: init?.signal ?? AbortSignal.timeout(20_000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path.slice(0, 40)}: ${r.status} ${text.slice(0, 400)}`);
  return JSON.parse(text);
};

try {
  // biome-ignore lint/suspicious/noExplicitAny: answers of a service under test
  const presets: any[] = await waitForStart({
    what: "AIOStreams",
    ms: START_WAIT,
    ready: () =>
      get("/api/v1/status", { signal: AbortSignal.timeout(5_000) }).then(
        (s) => s.data.settings.presets ?? undefined,
        () => undefined,
      ),
    ended: () => containerEnded(container),
  });

  const own = presets.filter(isOwnFiles).map((p) => p.ID as string);
  check(own.length === 2 && own.includes("library"), `the catalog has two add-ons for own files (${own.length})`);

  const example = loadConfig(new URL("../docs/example/loge.yaml", import.meta.url).pathname);
  example.presets.language.prefer = ["original", "en", "de"];
  const account = own.find((id) => id !== "library") ?? "library";
  const streamAddons = [
    { type: account, options: { url: `${fake}/own/manifest.json` } },
    // AIOStreams marks its streams as "in the account", as it does when that is so
    { type: "custom", options: { name: "Public", manifestUrl: `${fake}/public/manifest.json`, libraryAddon: true } },
  ];
  const config = buildConfig({ ...example, sources: { ...example.sources, streamAddons } }, presets, "no-real-key");
  // the catalog for search is somebody's server on the internet, and says nothing about streams
  config.presets = config.presets.filter((p) => p.instanceId !== "meta");
  const user = await get("/api/v1/user", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config, password: "smoke-streams-1" }),
  });
  check(true, "AIOStreams accepts Loge's config");

  /** The files AIOStreams lists, in order, and which of them Loge's player takes for a film it is not sure of. */
  const ask = async (q: Question, type = "movie", episode = "") => {
    const id = `tt9${String(questions.push(q) - 1).padStart(6, "0")}${episode}`;
    const r = await get(`/stremio/${user.data.uuid}/${user.data.encryptedPassword}/stream/${type}/${id}.json`);
    // without any stream it answers with a note about the filters, which has no address
    // biome-ignore lint/suspicious/noExplicitAny: answers of a service under test
    const streams: any[] = r.streams.filter((s: any) => s.url);
    const files = streams.map((s) => String(s.behaviorHints.filename));
    // as Gelato hands them to Jellyfin: the name, then the description
    const item = DtoSchema.parse({
      ...{ Id: id, Type: "Movie", Name: q.title, ProductionYear: q.year, LocationType: "Remote" },
      MediaSources: streams.map((s, i) => ({ Id: `${i}`, Protocol: "Http", Name: `${s.name}\n${s.description}` })),
    });
    return { files: `${files}`, unsure: `${files.filter((_, i) => toVersions(item)[i]?.unsure)}` };
  };

  for (const { files, ...film } of FILMS) {
    for (const [path, place] of Object.entries(files)) {
      const file = path.split("/").at(-1);
      const both = await ask({ ...film, file: path, others: [PUBLIC] });
      const alone = await ask({ ...film, file: path, others: [] });
      const want = `${place === "gone" ? [PUBLIC] : place === "first" ? [file, PUBLIC] : [PUBLIC, file]}`;
      const wantAlone = place === "last" || place === "gone" ? "" : file;
      const unsure = place === "last" || place === "maybe" ? file : "";
      const unsureAlone = place === "maybe" ? file : "";
      const ok =
        both.files === want && alone.files === wantAlone && both.unsure === unsure && alone.unsure === unsureAlone;
      const got = ok ? "" : `, but got ${JSON.stringify({ both, alone })}`;
      check(ok, `${film.title} (${film.year}): ${path} → ${place}${got}`);
    }
  }
  // Whatever another add-on finds stays as it is, also when the file is in the account.
  const harbor = { title: "Harbor", year: 2003 };
  for (const name of ["Harbor.German.DL.1080p.WEB.mkv", "Harbor.2.2004.1080p.mkv"]) {
    const { files, unsure } = await ask({ ...harbor, others: [name] });
    check(files === name && !unsure, `found by another add-on: ${name} → listed, got "${files}"`);
  }
  // Last in the list, but not the first to go when it is full.
  const many = Array.from({ length: 25 }, (_, i) => `Public.Release.${i}.1080p.mkv`);
  const { files: full } = await ask({ ...harbor, file: "Der.Hafen.2003.1080p.mkv", others: many });
  check(full.endsWith("Der.Hafen.2003.1080p.mkv"), `a full list still has the own file, got "${full}"`);
  // 1080p and 4K take every row of a full list. 720p for a slow line comes on top, in every language, and takes no row.
  const rates: Record<string, number> = {};
  const releases = (n: number, tag: string, rate: number) => {
    for (let i = 0; i < n; i++) rates[`Harbor.2003.${tag}.WEB-DL.H264-g${i}.mkv`] = rate - i / 10;
  };
  releases(14, "English.1080p", 9);
  releases(12, "English.2160p", 24);
  const big = await ask({ ...harbor, others: Object.keys(rates), rates });
  releases(6, "English.720p", 6);
  releases(5, "English.HDTV.720p", 3);
  releases(3, "German.720p", 2);
  const withSmall = await ask({ ...harbor, others: Object.keys(rates), rates });
  const rows = withSmall.files.split(",");
  const hd = rows.filter((f) => f.includes(".720p."));
  const best = (tag: string) =>
    Object.keys(rates)
      .filter((f) => f.includes(tag))
      .slice(0, 10); // biggest first
  check(big.files === `${[...best(".1080p."), ...best(".2160p.")]}`, `the best 10 in 1080p, then in 4K: ${big.files}`);
  check(
    rows.filter((f) => !f.includes(".720p.")).join() === big.files,
    "with 720p the same 1080p and 4K versions are listed, in the same order",
  );
  const fullOwn = await ask({ ...harbor, file: "Der.Hafen.2003.1080p.mkv", others: Object.keys(rates), rates });
  check(fullOwn.files === `${withSmall.files},Der.Hafen.2003.1080p.mkv`, "and the own file after all of them");
  const slow = hd.filter((f) => (rates[f] ?? 9) <= 4);
  check(slow.filter((f) => f.includes("English")).length >= 2, `English 720p for a slow line: ${hd}`);
  check(slow.filter((f) => f.includes("German")).length === 2, `German 720p for a slow line: ${hd}`);
  check(hd.length <= 9, `not more than its places (${hd.length})`);

  for (const [file, listed] of Object.entries(EPISODES)) {
    const { files } = await ask({ title: "Harbor Watch", year: 2010, file, others: [] }, "series", ":1:3");
    check(files === (listed ? file : ""), `episode 3: ${file} → ${listed ? "listed" : "gone"}, got "${files}"`);
  }
} catch (e) {
  failed++;
  console.log(`FAIL ${(e as Error).message}`);
} finally {
  if (failed) {
    console.log(`the container: ${containerEnded(container) ?? "still running"}`);
    try {
      console.log(execFileSync("docker", ["logs", "--tail", "150", container], { encoding: "utf8" }));
    } catch (e) {
      console.log(`no log: ${(e as Error).message}`);
    }
  }
  remove();
  server.close();
}
console.log(failed ? `${failed} failed` : "all as expected");
process.exit(failed ? 1 : 0);
