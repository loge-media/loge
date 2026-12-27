// A made-up Stremio stream add-on on this computer: whatever film is asked for, it answers with the same generated one
// (a test pattern, a tone in "English" and another in "German", English subtitles). For the desktop's tests.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

export interface Fixture {
  url: string;
  film: Buffer;
  close(): void;
}

/** Longer than ten minutes: the player takes a shorter stream for the clip of a debrid service (docs/player.md §2.7j). */
export async function startFixture(ffmpeg: string, dir: string, seconds = 620): Promise<Fixture> {
  const path = join(dir, "film.mp4");
  const words = join(dir, "film.srt");
  const at = (s: number) => `00:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")},000`;
  writeFileSync(
    words,
    Array.from(
      { length: Math.floor(seconds / 2) },
      (_, i) => `${i + 1}\n${at(i * 2)} --> ${at(i * 2 + 2)}\nLine ${i + 1}\n`,
    ).join("\n"),
  );
  execFileSync(
    ffmpeg,
    [
      ...["-v", "error", "-y"],
      ...["-f", "lavfi", "-i", `testsrc2=size=960x540:rate=24:duration=${seconds}`],
      ...["-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`],
      ...["-f", "lavfi", "-i", `sine=frequency=880:duration=${seconds}`],
      ...["-i", words, "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s"],
      ...["-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=deu", "-metadata:s:s:0", "language=eng"],
      ...["-disposition:a:0", "default", "-disposition:s:0", "0"],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-crf", "35", "-pix_fmt", "yuv420p", "-g", "50"],
      ...["-c:a", "aac", "-c:s", "mov_text", "-movflags", "+faststart"],
      path,
    ],
    { stdio: "inherit" },
  );
  const film = readFileSync(path);
  let url = "";
  const server = createServer((req, res) => {
    const json = (body: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      res.end(JSON.stringify(body));
    };
    const p = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    if (p === "/manifest.json")
      return json({
        id: "loge.fixture",
        version: "1.0.0",
        name: "Loge fixture",
        description: "A test pattern",
        types: ["movie"],
        idPrefixes: ["tt"],
        resources: ["stream"],
        catalogs: [],
      });
    if (p.startsWith("/stream/movie/tt"))
      return json({
        streams: [
          {
            name: "Fixture 720p",
            description: "Loge.Test.Pattern.720p.WEB-DL.H264.mp4",
            url: `${url}/film.mp4`,
            behaviorHints: { filename: "Loge.Test.Pattern.720p.WEB-DL.H264.mp4", videoSize: film.length },
          },
        ],
      });
    if (p === "/film.mp4") {
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      const from = m ? Number(m[1]) : 0;
      const to = m?.[2] ? Math.min(Number(m[2]), film.length - 1) : film.length - 1;
      res.writeHead(m ? 206 : 200, {
        "Content-Type": "video/mp4",
        "Accept-Ranges": "bytes",
        "Content-Length": to - from + 1,
        ...(m ? { "Content-Range": `bytes ${from}-${to}/${film.length}` } : {}),
      });
      return req.method === "HEAD" ? res.end() : res.end(film.subarray(from, to + 1));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, film, close: () => server.close() };
}
