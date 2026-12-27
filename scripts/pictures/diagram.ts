// The README's drawing of the parts, as SVG. Not Mermaid: on a phone GitHub shrinks that to the width of the page and puts
// its buttons on top of it. Three columns, and letters large enough for 360 pixels.

const COLOURS = {
  light: { box: "#f6f8fa", edge: "#d0d7de", name: "#1f2328", note: "#59636e", line: "#818b98" },
  dark: { box: "#151b23", edge: "#3d444d", name: "#f0f6fc", note: "#9198a1", line: "#7d8590" },
};
export type Theme = keyof typeof COLOURS;
export const THEMES = Object.keys(COLOURS) as Theme[];

const [W, H] = [208, 74];
const X = [2, 256, 510];
const row = (n: number) => 194 + n * 122;

/** Column, row, name, what it is. */
const PARTS: [number, number, string, string][] = [
  [0, 0, "Jellyfin", "media server"],
  [1, 0, "Player", "in the browser"],
  [2, 0, "Seerr", "requests"],
  [0, 1, "AIOStreams", "your stream add-ons"],
  [1, 1, "Your films", "and series"],
  [2, 1, "Sonarr, Radarr", "series, films"],
  [0, 2, "Bazarr", "subtitles"],
  [1, 2, "Download client", "fetches the files"],
  [2, 2, "Prowlarr", "your indexers"],
];

/** Who talks to whom; every line ends in an arrow. */
const LINES = [
  "M360 60V84", // the devices to Caddy
  "M106 146V190",
  "M360 146V190",
  "M614 146V190",
  "M256 231H214", // the player to Jellyfin
  "M614 268V312", // Seerr to Sonarr and Radarr
  "M614 390V434", // on to Prowlarr
  "M510 353H487V475H468", // and to the download client
  "M360 438V394", // which puts the files there
  "M210 475H233V353H252", // Bazarr puts subtitles next to them
  "M360 316V292H140V272", // Jellyfin has the films
  "M72 316V272", // and the streams
];

export function diagram(theme: Theme): string {
  const c = COLOURS[theme];
  const box = (x: number, y: number, w: number, h: number, r: number) =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${c.box}" stroke="${c.edge}" stroke-width="2"/>`;
  const text = (x: number, y: number, size: number, fill: string, s: string, weight = 400) =>
    `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}">${s}</text>`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 514" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans',Helvetica,Arial,sans-serif" text-anchor="middle">`,
    `<defs><marker id="a" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0L8 4L0 8z" fill="${c.line}"/></marker></defs>`,
    `<g fill="none" stroke="${c.line}" stroke-width="2" stroke-linejoin="round">`,
    ...LINES.map((d) => `<path d="${d}" marker-end="url(#a)"/>`),
    "</g>",
    box(180, 2, 360, 56, 28),
    text(360, 38, 23, c.name, "TV, phone, browser", 600),
    box(2, 88, 716, 56, 12),
    text(
      360,
      124,
      23,
      c.name,
      `Caddy <tspan font-weight="400" font-size="19" fill="${c.note}">the front door</tspan>`,
      600,
    ),
    ...PARTS.flatMap(([col, r, name, note]) => {
      const [x, y] = [X[col] ?? 0, row(r)];
      return [
        box(x, y, W, H, 12),
        text(x + W / 2, y + 33, 23, c.name, name, 600),
        text(x + W / 2, y + 58, 19, c.note, note),
      ];
    }),
    "</svg>\n",
  ].join("\n");
}
