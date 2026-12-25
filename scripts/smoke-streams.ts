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

/**
 * first: listed like any other stream (here: before the public one, it is bigger)
 * last:  listed after the public ones, and Loge's player takes it for a file that may be another film
 * year:  listed after the public ones, and also when there is nothing else
 * gone:  not listed
 */
type Place = "first" | "last" | "year" | "gone";
interface Film {
  title: string;
  year: number;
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
      // a translated name, a word before the year
      "Der.Hafen.2003.German.1080p.mkv": "year",
      "Harbor.German.2003.1080p.mkv": "year",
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
    },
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

/** One question to AIOStreams: a film (or episode 3 of the series), one own file, with or without a public stream. */
interface Question {
  title: string;
  year: number;
  file: string;
  others: boolean;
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
  if (path.startsWith("/meta/")) {
    const year = String(q.year);
    return send({ meta: { id, type: path.split("/")[2], name: q.title, year, releaseInfo: year } });
  }
  if (path.startsWith("/own/")) return send({ streams: [stream(q.file, 5e9)] });
  if (path.startsWith("/public/")) return send({ streams: q.others ? [stream(PUBLIC, 3e9)] : [] });
  send({}, 404);
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const fake = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const versions = JSON.parse(readFileSync(new URL("../versions.json", import.meta.url), "utf8"));
const image = process.argv[2] ?? versions.images?.aiostreams ?? versions.services?.aiostreams;
const port = 20000 + Math.floor(Math.random() * 20000);
const api = `http://127.0.0.1:${port}`;
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const container = docker(
  ...["run", "-d", "--rm", "--network", "host"],
  ...["-e", `PORT=${port}`, "-e", `BASE_URL=${api}`, "-e", `SECRET_KEY=${randomBytes(32).toString("hex")}`],
  ...["-e", "DATABASE_URI=sqlite:///tmp/smoke.sqlite", "-e", "LOG_LEVEL=warn", "-e", "DISABLE_RATE_LIMITS=true"],
  // film titles and years: from here
  ...[
    "-e",
    `REQUEST_URL_MAPPINGS=${JSON.stringify({ "https://v3-cinemeta.strem.io": fake, "https://v3.sg.media-imdb.com": fake })}`,
  ],
  image,
);

let failed = 0;
const check = (ok: boolean, what: string) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};
// biome-ignore lint/suspicious/noExplicitAny: answers of a service under test
const get = async (path: string, init?: RequestInit): Promise<any> => {
  const r = await fetch(api + path, { ...init, signal: AbortSignal.timeout(20_000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path.slice(0, 40)}: ${r.status} ${text.slice(0, 400)}`);
  return JSON.parse(text);
};

try {
  // biome-ignore lint/suspicious/noExplicitAny: answers of a service under test
  let presets: any[] | undefined;
  for (let i = 0; i < 90 && !presets; i++) {
    presets = await get("/api/v1/status").then(
      (s) => s.data.settings.presets,
      () => new Promise<undefined>((ok) => setTimeout(() => ok(undefined), 1000)),
    );
  }
  if (!presets) throw new Error("AIOStreams did not start");

  const own = presets.filter(isOwnFiles).map((p) => p.ID as string);
  check(own.length === 2 && own.includes("library"), `the catalog has two add-ons for own files (${own.length})`);

  const example = loadConfig(new URL("../docs/example/loge.yaml", import.meta.url).pathname);
  const account = own.find((id) => id !== "library") ?? "library";
  const streamAddons = [
    { type: account, options: { url: `${fake}/own/manifest.json` } },
    { type: "custom", options: { name: "Public", manifestUrl: `${fake}/public/manifest.json` } },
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

  for (const { title, year, files } of FILMS) {
    for (const [path, place] of Object.entries(files)) {
      const file = path.split("/").at(-1);
      const both = await ask({ title, year, file: path, others: true });
      const alone = await ask({ title, year, file: path, others: false });
      const want = `${place === "gone" ? [PUBLIC] : place === "first" ? [file, PUBLIC] : [PUBLIC, file]}`;
      const wantAlone = place === "first" || place === "year" ? file : "";
      const unsure = place === "last" ? file : "";
      const ok = both.files === want && alone.files === wantAlone && both.unsure === unsure && !alone.unsure;
      const got = ok ? "" : `, but got ${JSON.stringify({ both, alone })}`;
      check(ok, `${title} (${year}): ${path} → ${place}${got}`);
    }
  }
  for (const [file, listed] of Object.entries(EPISODES)) {
    const { files } = await ask({ title: "Harbor Watch", year: 2010, file, others: false }, "series", ":1:3");
    check(files === (listed ? file : ""), `episode 3: ${file} → ${listed ? "listed" : "gone"}, got "${files}"`);
  }
} catch (e) {
  failed++;
  console.log(`FAIL ${(e as Error).message}`);
} finally {
  if (failed) console.log(execFileSync("docker", ["logs", "--tail", "40", container], { encoding: "utf8" }));
  docker("rm", "-f", container);
  server.close();
}
console.log(failed ? `${failed} failed` : "all as expected");
process.exit(failed ? 1 : 0);
