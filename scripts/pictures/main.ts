// The pictures in README.md, made again after a change to the look: pnpm docs:pictures
// The built pages of the player and the panel in Chromium, with invented titles and posters drawn by art.ts. The player's
// server is the real one in front of a small stand-in for Jellyfin; the panel's pages get their answers from here. No
// Docker, no internet. Needs `pnpm exec playwright install --only-shell chromium` once. `pnpm docs:pictures tour` makes
// only what has "tour" in its name.
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { type Browser, type BrowserContextOptions, chromium, type Page } from "playwright";
import { createPlayer, DEFAULT_DIST } from "../../src/player/server.ts";
import { serviceName } from "../../src/plugins/meta.ts";
import { TOKEN, testSettings } from "../../test/fakes/jellyfin.ts";
import { draw, type Shape, TITLES, type Title } from "./art.ts";
import { diagram, THEMES } from "./diagram.ts";
import { type Drawn, idOf, LOGIN, pictureJellyfin } from "./jellyfin.ts";
import { animate, type Frame } from "./webp.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const OUT = join(root, "docs/images");
const PANEL = join(root, "web/dist");
const only = process.argv[2];
const wanted = (name: string) => !only || name.includes(only);

for (const dist of [DEFAULT_DIST, PANEL]) {
  if (!existsSync(join(dist, "index.html")))
    throw new Error(`${dist} is missing: run pnpm docs:pictures, it builds it`);
}
mkdirSync(OUT, { recursive: true });

const browser: Browser = await chromium.launch();
/** Where pictures are drawn and encoded. */
const studio = await browser.newPage();
await studio.setContent("<!doctype html><body></body>");
const geist = readFileSync(
  createRequire(import.meta.url).resolve("@fontsource-variable/geist/files/geist-latin-wght-normal.woff2"),
).toString("base64");
const FONT = `<style>@font-face{font-family:Geist;font-weight:100 900;src:url(data:font/woff2;base64,${geist})}body{margin:0}svg{display:block}</style>`;

/** As WebP, `width` pixels wide. Strings for the browser: the scripts' TypeScript has no DOM types. */
async function toWebp(picture: Buffer, quality: number, width?: number): Promise<Buffer> {
  const url = `data:image/${picture[0] === 0xff ? "jpeg" : "png"};base64,${picture.toString("base64")}`;
  const data = await studio.evaluate<string>(`(async () => {
    const img = new Image();
    img.src = ${JSON.stringify(url)};
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = ${width ?? "img.width"};
    canvas.height = Math.round((canvas.width * img.height) / img.width);
    const g = canvas.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/webp", ${quality});
  })()`);
  return Buffer.from(data.slice(data.indexOf(",") + 1), "base64");
}

function save(name: string, data: Buffer) {
  writeFileSync(join(OUT, name), data);
  console.log(`docs/images/${name}  ${Math.round(data.length / 1024)} kB`);
}

// ---------------------------------------------------------------- the posters

const art = new Map<string, Buffer<ArrayBuffer>>();
const artKey = (t: Title, shape: Shape, variant: number) => `${t.name} ${shape} ${variant}`;
function artOf(t: Title, shape: Shape, variant = 0): Buffer<ArrayBuffer> {
  const picture = art.get(artKey(t, shape, variant));
  if (!picture) throw new Error(`not drawn: ${artKey(t, shape, variant)}`);
  return picture;
}
{
  const easel = await browser.newPage();
  for (const t of TITLES) {
    const stills = t.kind === "Series" ? [1, 2, 3, 4, 5, 6].map((v) => ["still", v] as const) : [];
    for (const [shape, variant] of [["poster", 0], ["backdrop", 0], ...stills] as const) {
      const d = draw(t, shape, variant);
      await easel.setViewportSize({ width: d.width, height: d.height });
      await easel.setContent(FONT + d.svg);
      await easel.evaluate("document.fonts.ready.then(() => 0)");
      art.set(artKey(t, shape, variant), Buffer.from(await easel.screenshot({ type: "jpeg", quality: 90 })));
    }
  }
  await easel.close();
}
const image = ({ title, variant }: Drawn, poster: boolean) =>
  artOf(title, poster ? "poster" : variant ? "still" : "backdrop", variant);

const title = (name: string): Title => {
  const t = TITLES.find((x) => x.name === name);
  if (!t) throw new Error(`no title "${name}"`);
  return t;
};

// ---------------------------------------------------------------- the player

/** What plays: a few seconds of slow camera movement over the film's own picture. */
async function film(t: Title): Promise<Buffer<ArrayBuffer>> {
  const page = await browser.newPage();
  const url = `data:image/jpeg;base64,${artOf(t, "backdrop").toString("base64")}`;
  const data = await page.evaluate<string>(`(async () => {
    const img = new Image();
    img.src = ${JSON.stringify(url)};
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 720;
    const g = canvas.getContext("2d");
    const recorder = new MediaRecorder(canvas.captureStream(20), {
      mimeType: "video/webm;codecs=vp8", videoBitsPerSecond: 6e6 });
    const chunks = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    const began = performance.now();
    const paint = () => {
      const w = 1360 + (performance.now() - began) / 90;
      g.drawImage(img, (1280 - w) * 0.6, (720 - w * 0.5625) / 2, w, w * 0.5625);
    };
    paint();
    const timer = setInterval(paint, 50);
    const stopped = new Promise((r) => { recorder.onstop = r; });
    recorder.start();
    await new Promise((r) => setTimeout(r, 10000));
    recorder.stop();
    await stopped;
    clearInterval(timer);
    const reader = new FileReader();
    return new Promise((r) => {
      reader.onload = () => r(reader.result.slice(reader.result.indexOf(",") + 1));
      reader.readAsDataURL(new Blob(chunks));
    });
  })()`);
  await page.close();
  return Buffer.from(data, "base64");
}

const PLAYED = title("Low Tide Radio");
const clip = wanted("tour") ? await film(PLAYED) : Buffer.alloc(0);
const jellyfin = pictureJellyfin(image);

function ranged(data: Buffer<ArrayBuffer>, range: string | null): Response {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? "");
  const headers = { "Content-Type": "video/webm", "Accept-Ranges": "bytes" };
  if (!m) return new Response(data, { headers });
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
  return new Response(data.subarray(start, end + 1), {
    status: 206,
    headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${data.length}` },
  });
}

const dataDir = mkdtempSync(join(tmpdir(), "loge-pictures-"));
const player = createPlayer({
  dataDir,
  token: TOKEN,
  dist: DEFAULT_DIST,
  freeBytes: async () => 1e12,
  logSink: (line) => process.env.DEBUG && console.error(line),
  fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.host !== "jellyfin.test") throw new TypeError("fetch failed");
    if (/^\/videos\/[^/]+\/stream/i.test(url.pathname)) return ranged(clip, req.headers.get("range"));
    return jellyfin.fetch(req);
  }) as typeof fetch,
});
player.settings.save(testSettings({ features: ["films", "series"], seerr: null, panelUrl: null }));
const server = serve({ fetch: player.app.fetch, port: 0, hostname: "127.0.0.1" });
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("no port");
const base = `http://127.0.0.1:${address.port}`;

/** The name of the product may change: the pictures show the mark without it, where the pages allow that. */
const NAMELESS = `span:has(> .lg-brand-mark) > span:not(.lg-brand-mark) { display: none !important; }
  ::-webkit-scrollbar { display: none; }`;

async function visitor(options: BrowserContextOptions): Promise<Page> {
  const context = await browser.newContext({
    locale: "en-GB",
    timezoneId: "Europe/London",
    bypassCSP: true,
    ...options,
  });
  // the recorded film is seconds long and stands for a whole one
  await context.addInitScript(`Object.defineProperty(HTMLMediaElement.prototype, "duration", {
    get() { return this.readyState ? ${PLAYED.minutes * 60} : NaN; } });
    addEventListener("DOMContentLoaded", () => {
      const s = document.createElement("style");
      s.textContent = ${JSON.stringify(NAMELESS)};
      document.head.append(s);
    });`);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  return page;
}

async function signedIn(options: BrowserContextOptions): Promise<Page> {
  const page = await visitor(options);
  await page.goto(`${base}/login`);
  await page.locator('input[name="username"]').fill(LOGIN.username);
  await page.locator('input[name="password"]').fill(LOGIN.password);
  await page.locator('button[type="submit"]').click();
  await page.locator("[data-hero]").waitFor();
  return page;
}

/** Until every picture on the page is there and nothing moves in any more. */
async function settled(page: Page) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(
    "Promise.all([...document.images].filter((i) => i.loading !== 'lazy').map((i) => i.decode().catch(() => 0))).then(() => 0)",
  );
  await page.waitForTimeout(900);
}

/** Phones next to each other on nothing, so that the picture suits a light and a dark page. */
async function phones(shots: Buffer[]): Promise<Buffer> {
  const page = await browser.newPage({ viewport: { width: 1200, height: 860 }, deviceScaleFactor: 1.5 });
  const screens = shots.map((s) => `<img src="data:image/png;base64,${s.toString("base64")}">`).join("");
  await page.setContent(`<style>
    body { margin: 0; display: flex; justify-content: space-between; padding: 8px 6px; }
    img { width: 366px; border: 7px solid #1c1f27; border-radius: 46px; box-shadow: 0 0 0 1.5px #59606e; }
  </style>${screens}`);
  await page.waitForTimeout(200);
  const height = await page.evaluate<number>("document.querySelector('img').offsetHeight + 16");
  const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: 1200, height } });
  await page.close();
  return png;
}

if (wanted("player")) {
  const page = await signedIn({ viewport: { width: 1360, height: 880 }, deviceScaleFactor: 1.5 });
  await settled(page);
  save("player.webp", await toWebp(await page.screenshot(), 0.86));
  await page.context().close();
}

if (wanted("phones")) {
  const page = await signedIn({
    viewport: { width: 390, height: 800 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const shots: Buffer[] = [];
  await settled(page);
  shots.push(await page.screenshot());
  for (const path of [`/item/${idOf(title("Under Blue Pines"))}`, "/films"]) {
    await page.goto(base + path);
    await settled(page);
    shots.push(await page.screenshot());
  }
  save("phones.webp", await toWebp(await phones(shots), 0.86));
  await page.context().close();
}

if (wanted("tour")) {
  const size = { width: 1024, height: 576 };
  const page = await signedIn({ viewport: size });
  await page.evaluate(`(() => {
    const dot = document.createElement("div");
    dot.style.cssText = "position:fixed;z-index:9999;left:-60px;top:0;width:26px;height:26px;margin:-13px;border-radius:50%;" +
      "background:#fff8;border:2px solid #fff;box-shadow:0 1px 8px #000a;pointer-events:none;transition:transform .15s";
    document.documentElement.append(dot);
    addEventListener("pointermove", (e) => { dot.style.left = e.clientX + "px"; dot.style.top = e.clientY + "px"; }, true);
    addEventListener("pointerdown", () => { dot.style.transform = "scale(.65)"; }, true);
    addEventListener("pointerup", () => { dot.style.transform = ""; }, true);
  })()`);
  await settled(page);
  const taken: { jpeg: Buffer; at: number }[] = [];
  let filming = true;
  const camera = (async () => {
    while (filming) {
      const at = performance.now();
      taken.push({ jpeg: await page.screenshot({ type: "jpeg", quality: 92 }), at });
      await new Promise((r) => setTimeout(r, Math.max(0, 125 - (performance.now() - at))));
    }
  })();
  const press = async (selector: string) => {
    const box = await page.locator(selector).first().boundingBox();
    if (!box) throw new Error(`nothing to press: ${selector}`);
    await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 150), { steps: 14 });
    await page.waitForTimeout(350);
    await page.mouse.down();
    await page.waitForTimeout(120);
    await page.mouse.up();
  };
  await page.mouse.move(620, 380);
  await page.waitForTimeout(900);
  for (let i = 0; i < 14; i++) {
    await page.mouse.wheel(0, 56);
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(700);
  await press(`a[href="/item/${idOf(PLAYED)}"]`);
  await page.waitForURL("**/item/**");
  await page.waitForTimeout(1900);
  await press('a[href^="/watch/"]');
  await page.waitForURL("**/watch/**");
  await page.locator("video").waitFor();
  await page.mouse.move(420, 300, { steps: 6 });
  await page.waitForTimeout(3200);
  filming = false;
  await camera;
  const end = performance.now();
  const frames: Frame[] = [];
  let before: Buffer | undefined;
  for (const [i, f] of taken.entries()) {
    const ms = Math.round((taken[i + 1]?.at ?? end + 600) - f.at);
    const last = frames.at(-1);
    if (last && before?.equals(f.jpeg)) last.ms += ms;
    else frames.push({ webp: await toWebp(f.jpeg, 0.62), ms });
    before = f.jpeg;
  }
  save("tour.webp", animate(frames, size.width, size.height));
  // for whoever asked their system for less movement
  const still = taken.at(-6) ?? taken[0];
  if (still) save("tour-still.webp", await toWebp(still.jpeg, 0.8));
  await page.context().close();
}

// ---------------------------------------------------------------- the panel

const versions = JSON.parse(readFileSync(join(root, "versions.json"), "utf8")) as { images: Record<string, string> };
const service = (id: string, open = true) => ({
  id,
  plugin: "core",
  wanted: true,
  state: "running",
  status: "Up 3 days (healthy)",
  image: versions.images[id],
  port: open ? 8096 : null,
  healthy: true,
  link: open ? { service: id, title: serviceName(id) } : null,
  tailnet: null,
  open: null,
  adopted: false,
});
const config = { mode: "download", content: ["movies", "series"], plugins: ["core"], sources: {}, adopt: {} };
const ANSWERS = (setupDone: boolean): Record<string, unknown> => ({
  "/api/state": { admin: true, user: "dora", version: "", setupDone },
  "/api/config": {
    config: { ...config, plugins: setupDone ? ["core", "downloads", "requests", "subtitles"] : ["core"] },
    setupDone,
    secrets: {},
    touched: setupDone ? ["content", "mode", "plugins"] : [],
    rev: 1,
  },
  "/api/services": [
    ...["jellyfin", "prowlarr", "sonarr", "radarr", "qbittorrent", "seerr", "bazarr"].map((x) => service(x)),
    service("flaresolverr", false),
    service("recyclarr", false),
    service("caddy", false),
  ],
  "/api/jobs": [],
  "/api/apps-login": { user: "dora", password: "made up" },
  "/api/run": { running: null, id: null, last: null },
  "/api/run/logs": [],
  "/api/adopt": { found: [], configured: {}, suggested: {}, add: [], changes: [], problems: [] },
});
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

async function panel(path: string, setupDone: boolean, options: BrowserContextOptions): Promise<Page> {
  const page = await visitor(options);
  const answers = ANSWERS(setupDone);
  await page.route("http://panel.test/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith("/api/")) {
      return pathname in answers
        ? route.fulfill({ json: answers[pathname] })
        : route.fulfill({ status: 404, json: { error: `no answer for ${pathname}` } });
    }
    const file = join(PANEL, pathname);
    const found = extname(pathname) && existsSync(file) ? file : join(PANEL, "index.html");
    return route.fulfill({ body: readFileSync(found), contentType: TYPES[extname(found)] ?? "text/plain" });
  });
  await page.goto(`http://panel.test/${path}`);
  await page.locator("h1").waitFor();
  await settled(page);
  return page;
}

/** The page from the top of one element to the end of another, with some room around it. */
async function part(page: Page, from: string, to: string, room = 20): Promise<Buffer> {
  const [a, b] = [await page.locator(from).first().boundingBox(), await page.locator(to).first().boundingBox()];
  if (!a || !b) throw new Error(`not on the page: ${from} or ${to}`);
  const clip = { x: a.x - room, y: a.y - room, width: a.width + 2 * room, height: b.y + b.height - a.y + 2 * room };
  return page.screenshot({ clip, fullPage: true });
}

if (wanted("setup")) {
  const page = await panel("start", false, { viewport: { width: 900, height: 1200 }, deviceScaleFactor: 1.5 });
  await page.locator('input[name="mode"][value="download"]').check();
  await page.waitForTimeout(300);
  save("setup.webp", await toWebp(await part(page, "#kinds", "section.card", 14), 0.86));
  await page.context().close();
}

if (wanted("services")) {
  const page = await panel("services", true, { viewport: { width: 900, height: 1200 }, deviceScaleFactor: 1.5 });
  save("services.webp", await toWebp(await part(page, "#svc-stats", "#svc-caddy"), 0.86));
  await page.context().close();
}

for (const theme of THEMES) if (wanted("parts")) save(`parts-${theme}.svg`, Buffer.from(diagram(theme)));

await browser.close();
server.close();
rmSync(dataDir, { recursive: true, force: true });
