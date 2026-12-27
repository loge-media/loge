// The invented films and series of the README's pictures, and their posters: drawn here as SVG, so nothing in a picture
// belongs to anybody else. No real titles, studios or people.

export type Scene =
  | "lighthouse"
  | "moons"
  | "ferry"
  | "planet"
  | "tower"
  | "storm"
  | "dunes"
  | "reactor"
  | "kites"
  | "pines"
  | "station"
  | "street";

export interface Title {
  name: string;
  kind: "Movie" | "Series";
  year: number;
  scene: Scene;
  /** sky top, sky bottom, light, near ground */
  colours: readonly [string, string, string, string];
  minutes: number;
  rating: number;
  genres: string[];
  overview: string;
  /** how far somebody got, in percent */
  progress?: number;
}

export const TITLES: readonly Title[] = [
  {
    name: "Saltglass Harbour",
    kind: "Movie",
    year: 2024,
    scene: "lighthouse",
    colours: ["#1b1f4b", "#f0876a", "#ffd9a0", "#0c1128"],
    minutes: 112,
    rating: 8.1,
    genres: ["Drama", "Mystery"],
    overview:
      "The light on the rock has been dark for thirty years. On the night it comes back on, a harbour pilot rows out to see who lit it.",
    progress: 38,
  },
  {
    name: "Nine Paper Moons",
    kind: "Movie",
    year: 2023,
    scene: "moons",
    colours: ["#170f33", "#6a3f8f", "#ffe3a3", "#140c26"],
    minutes: 96,
    rating: 7.6,
    genres: ["Family", "Fantasy"],
    overview: "Two sisters fold a moon for every night their father is away. The ninth one starts to shine.",
  },
  {
    name: "The Last Ferry to Ostrel",
    kind: "Movie",
    year: 2022,
    scene: "ferry",
    colours: ["#0f3440", "#8fc7b5", "#fff1c9", "#08222b"],
    minutes: 104,
    rating: 7.4,
    genres: ["Thriller"],
    overview: "Eleven passengers, one crossing, and an island that is not on the captain's chart any more.",
  },
  {
    name: "Orbit of Small Things",
    kind: "Movie",
    year: 2025,
    scene: "planet",
    colours: ["#05060f", "#1d2f63", "#ff9f6b", "#04050c"],
    minutes: 121,
    rating: 8.3,
    genres: ["Science Fiction"],
    overview: "A repair crew of two keeps a forgotten station turning, one lost screw at a time.",
    progress: 64,
  },
  {
    name: "Low Tide Radio",
    kind: "Movie",
    year: 2021,
    scene: "tower",
    colours: ["#2a1140", "#ff6f91", "#ffd36e", "#150821"],
    minutes: 99,
    rating: 7.2,
    genres: ["Comedy", "Music"],
    overview: "A pirate station broadcasts only while the sea is out. Then somebody answers.",
  },
  {
    name: "A Field Guide to Thunder",
    kind: "Movie",
    year: 2024,
    scene: "storm",
    colours: ["#141d2b", "#5d7f8c", "#fdf3b0", "#10180f"],
    minutes: 108,
    rating: 7.9,
    genres: ["Adventure"],
    overview: "A retired teacher and her grandson drive after the biggest storm in the county, for homework.",
  },
  {
    name: "Copper Meridian",
    kind: "Movie",
    year: 2020,
    scene: "dunes",
    colours: ["#7a2b1d", "#f6b05a", "#fff0c4", "#4a1713"],
    minutes: 134,
    rating: 7.7,
    genres: ["Western"],
    overview: "The railway was drawn on the map before anybody asked the desert.",
    progress: 12,
  },
  {
    name: "The Quiet Reactor",
    kind: "Movie",
    year: 2023,
    scene: "reactor",
    colours: ["#12443f", "#cfe3a2", "#fffbe0", "#0b2a28"],
    minutes: 117,
    rating: 7.5,
    genres: ["Drama"],
    overview: "The last shift of a power station, told by the people who have to switch it off.",
  },
  {
    name: "Eleven Kites",
    kind: "Movie",
    year: 2025,
    scene: "kites",
    colours: ["#1c5fa8", "#bfe6f2", "#ffffff", "#1d5a45"],
    minutes: 91,
    rating: 8.0,
    genres: ["Animation", "Family"],
    overview: "One kite for every year they have been friends, and a hill with room for all of them.",
    progress: 81,
  },
  {
    name: "Under Blue Pines",
    kind: "Series",
    year: 2024,
    scene: "pines",
    colours: ["#071a2e", "#3f8fb0", "#dff6ff", "#04101c"],
    minutes: 48,
    rating: 8.4,
    genres: ["Crime", "Mystery"],
    overview: "A ranger finds a cabin in the forest that every map shows somewhere else.",
  },
  {
    name: "Station Juniper",
    kind: "Series",
    year: 2025,
    scene: "station",
    colours: ["#0b1030", "#7b5bd6", "#a7ffe0", "#070a1c"],
    minutes: 52,
    rating: 8.2,
    genres: ["Science Fiction"],
    overview: "Six botanists, a greenhouse in the ice, and a plant that keeps time.",
  },
  {
    name: "Kestrel Row",
    kind: "Series",
    year: 2023,
    scene: "street",
    colours: ["#1a1426", "#b8574a", "#ffcf7d", "#0e0a16"],
    minutes: 44,
    rating: 7.8,
    genres: ["Drama"],
    overview: "One street, twelve front doors, and the night the power went out.",
  },
];

/** The same numbers at every run, so a picture changes only when the pages do. */
function random(seed: string): () => number {
  let a = 0;
  for (const c of seed) a = (Math.imul(a, 31) + c.charCodeAt(0)) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const n = (x: number) => x.toFixed(1);

interface Stage {
  w: number;
  h: number;
  /** where the subject stands, and how large it is */
  x: number;
  s: number;
  rnd: () => number;
  sky: string;
  glow: string;
  light: string;
  ground: string;
}

/** A rolling line of land across the picture. */
function hills(t: Stage, y: number, height: number, colour: string, opacity = 1): string {
  const [a, b, c] = [t.rnd() * 6, t.rnd() * 6, t.rnd() * 6];
  const at = (x: number) =>
    y -
    height *
      (0.5 * Math.sin(a + (x / t.w) * 4.2) + 0.3 * Math.sin(b + (x / t.w) * 9.7) + 0.2 * Math.sin(c + (x / t.w) * 23));
  const points = Array.from({ length: 61 }, (_, i) => `${n((i / 60) * t.w)},${n(at((i / 60) * t.w))}`);
  return `<path d="M0,${t.h} L${points.join(" L")} L${t.w},${t.h} Z" fill="${colour}" opacity="${opacity}"/>`;
}

function stars(t: Stage, count: number, below = 0.6): string {
  return Array.from({ length: count }, () => {
    const r = t.s * (0.0012 + t.rnd() * 0.0028);
    return `<circle cx="${n(t.rnd() * t.w)}" cy="${n(t.rnd() * t.h * below)}" r="${n(r)}" fill="#fff" opacity="${(0.25 + t.rnd() * 0.7).toFixed(2)}"/>`;
  }).join("");
}

const glow = (x: number, y: number, r: number, opacity = 0.9) =>
  `<circle cx="${n(x)}" cy="${n(y)}" r="${n(r)}" fill="url(#light)" opacity="${opacity}"/>`;
const disc = (x: number, y: number, r: number, fill: string, more = "") =>
  `<circle cx="${n(x)}" cy="${n(y)}" r="${n(r)}" fill="${fill}" ${more}/>`;

/** Light on water: short strokes that get wider towards the viewer. */
function shimmer(t: Stage, x: number, from: number, to: number, width: number): string {
  return Array.from({ length: 34 }, (_, i) => {
    const y = from + ((to - from) * (i + t.rnd())) / 34;
    const w = width * (0.25 + (y - from) / (to - from)) * (0.3 + t.rnd() * 0.7);
    const left = x - w / 2 + (t.rnd() - 0.5) * width * 0.5;
    return `<rect x="${n(left)}" y="${n(y)}" width="${n(w)}" height="${n(t.s * 0.0035)}" rx="2" fill="${t.light}" opacity="${(0.12 + t.rnd() * 0.45).toFixed(2)}"/>`;
  }).join("");
}

function pine(x: number, base: number, height: number, colour: string): string {
  const tiers = [0, 1, 2, 3].map((i) => {
    const top = base - height + height * 0.2 * i;
    const half = height * (0.09 + 0.055 * i);
    return `M${n(x)},${n(top)} L${n(x + half)},${n(top + height * 0.34)} L${n(x - half)},${n(top + height * 0.34)} Z`;
  });
  return `<path d="${tiers.join(" ")} M${n(x - height * 0.02)},${n(base - height * 0.1)} h${n(height * 0.04)} v${n(height * 0.12)} h${n(-height * 0.04)} Z" fill="${colour}"/>`;
}

const SCENES: Record<Scene, (t: Stage) => string> = {
  lighthouse: (t) => {
    const sea = t.h * 0.7;
    const [x, s] = [t.x, t.s];
    const top = sea - s * 0.5;
    const lamp = top + s * 0.035;
    return `${stars(t, 60, 0.35)}${glow(x - s * 0.34, sea, s * 0.62)}${disc(x - s * 0.34, sea - s * 0.03, s * 0.1, t.light)}
      ${hills(t, sea - s * 0.02, s * 0.05, t.sky, 0.55)}
      <rect y="${n(sea)}" width="${t.w}" height="${n(t.h - sea)}" fill="${t.ground}"/>
      <rect y="${n(sea)}" width="${t.w}" height="${n(t.h - sea)}" fill="url(#sea)"/>
      ${shimmer(t, x - s * 0.34, sea, t.h, s * 0.5)}
      <path d="M${n(x)},${n(lamp)} L${n(x - s * 1.5)},${n(lamp - s * 0.42)} L${n(x - s * 1.5)},${n(lamp - s * 0.1)} Z" fill="url(#beamL)"/>
      <path d="M${n(x)},${n(lamp)} L${n(x + s * 1.2)},${n(lamp - s * 0.02)} L${n(x + s * 1.2)},${n(lamp + s * 0.2)} Z" fill="url(#beamR)"/>
      <path d="M${n(x - s * 0.28)},${n(sea + s * 0.09)} Q${n(x - s * 0.17)},${n(sea - s * 0.07)} ${n(x - s * 0.05)},${n(sea - s * 0.06)} L${n(x + s * 0.09)},${n(sea - s * 0.07)} Q${n(x + s * 0.2)},${n(sea - s * 0.02)} ${n(x + s * 0.34)},${n(sea + s * 0.09)} Z" fill="${t.ground}"/>
      <path d="M${n(x - s * 0.036)},${n(top + s * 0.07)} L${n(x + s * 0.036)},${n(top + s * 0.07)} L${n(x + s * 0.055)},${n(sea - s * 0.05)} L${n(x - s * 0.055)},${n(sea - s * 0.05)} Z" fill="#f4ead8"/>
      <path d="M${n(x)},${n(top + s * 0.07)} L${n(x + s * 0.036)},${n(top + s * 0.07)} L${n(x + s * 0.055)},${n(sea - s * 0.05)} L${n(x)},${n(sea - s * 0.05)} Z" fill="${t.sky}" opacity=".35"/>
      ${[0.15, 0.29].map((f) => `<path d="M${n(x - s * (0.037 + f * 0.045))},${n(top + s * f)} h${n(s * (0.074 + f * 0.09))} l${n(s * 0.004)},${n(s * 0.06)} h${n(-s * (0.082 + f * 0.09))} Z" fill="#c8443c"/>`).join("")}
      <rect x="${n(x - s * 0.046)}" y="${n(top + s * 0.06)}" width="${n(s * 0.092)}" height="${n(s * 0.012)}" fill="${t.ground}"/>
      <rect x="${n(x - s * 0.026)}" y="${n(top + s * 0.012)}" width="${n(s * 0.052)}" height="${n(s * 0.05)}" fill="#fff6d6"/>
      <path d="M${n(x - s * 0.036)},${n(top + s * 0.013)} L${n(x)},${n(top - s * 0.03)} L${n(x + s * 0.036)},${n(top + s * 0.013)} Z" fill="#a3322d"/>
      ${glow(x, lamp, s * 0.16)}
      <path d="M${n(x - s * 0.62)},${n(sea + s * 0.15)} q${n(s * 0.045)},${n(s * 0.035)} ${n(s * 0.11)},0 Z M${n(x - s * 0.57)},${n(sea + s * 0.15)} v${n(-s * 0.035)} h${n(s * 0.012)} v${n(s * 0.035)} Z" fill="#05070f"/>`;
  },
  moons: (t) => {
    const size = t.s;
    const moons = Array.from({ length: 9 }, (_, i) => {
      const x = t.x + size * (((i % 3) - 1) * 0.3 + (t.rnd() - 0.5) * 0.1);
      const y = t.h * 0.1 + size * (0.1 + Math.floor(i / 3) * 0.24 + t.rnd() * 0.08);
      const r = size * (0.045 + t.rnd() * 0.045) * (i === 4 ? 1.7 : 1);
      return `<path d="M${n(x)},0 V${n(y - r)}" stroke="#fff" stroke-width="${n(size * 0.0016)}" opacity=".35"/>
        ${i === 4 ? glow(x, y, r * 3.2) : ""}${disc(x, y, r, i === 4 ? "#fff3cf" : t.light, `opacity="${i === 4 ? 1 : 0.82}"`)}
        <path d="M${n(x)},${n(y - r)} A${n(r)},${n(r)} 0 0 1 ${n(x)},${n(y + r)} L${n(x + r * 0.35)},${n(y)} Z" fill="${t.sky}" opacity=".22"/>
        <path d="M${n(x)},${n(y - r)} L${n(x - r * 0.5)},${n(y + r * 0.1)} L${n(x)},${n(y + r)}" fill="none" stroke="${t.sky}" stroke-width="${n(r * 0.03)}" opacity=".3"/>`;
    }).join("");
    const y = t.h * 0.84;
    const child = (x: number, k: number) =>
      `${disc(x, y - size * 0.13 * k, size * 0.022 * k, t.ground)}<path d="M${n(x)},${n(y - size * 0.115 * k)} L${n(x + size * 0.035 * k)},${n(y + 4)} L${n(x - size * 0.035 * k)},${n(y + 4)} Z" fill="${t.ground}"/>`;
    return `${stars(t, 120, 0.8)}${moons}${hills(t, t.h * 0.86, size * 0.05, "#2b1a4d")}${hills(t, t.h * 0.9, size * 0.03, t.ground)}
      <path d="M0,${n(y + size * 0.02)} Q${n(t.x)},${n(y - size * 0.03)} ${t.w},${n(y + size * 0.04)} V${t.h} H0 Z" fill="${t.ground}"/>${child(t.x - size * 0.05, 1)}${child(t.x + size * 0.05, 0.78)}`;
  },
  ferry: (t) => {
    const [x, s] = [t.x, t.s];
    const sea = t.h * 0.66;
    const windows = Array.from(
      { length: 9 },
      (_, i) =>
        `<rect x="${n(x - s * 0.19 + i * s * 0.042)}" y="${n(sea - s * 0.082)}" width="${n(s * 0.022)}" height="${n(s * 0.02)}" fill="${t.light}"/>`,
    ).join("");
    return `${glow(x + s * 0.1, t.h * 0.34, s * 0.7)}${disc(x + s * 0.1, t.h * 0.34, s * 0.12, t.light, 'opacity=".9"')}
      ${hills(t, sea - s * 0.12, s * 0.12, "#2d6a70", 0.45)}${hills(t, sea - s * 0.03, s * 0.09, "#1d4f58", 0.7)}
      <rect y="${n(sea)}" width="${t.w}" height="${n(t.h - sea)}" fill="${t.ground}"/><rect y="${n(sea)}" width="${t.w}" height="${n(t.h - sea)}" fill="url(#sea)"/>
      ${shimmer(t, x + s * 0.1, sea, t.h, s * 0.5)}
      <path d="M${n(x - s * 0.3)},${n(sea - s * 0.045)} H${n(x + s * 0.32)} L${n(x + s * 0.26)},${n(sea + s * 0.035)} H${n(x - s * 0.25)} Z" fill="#0a1a20"/>
      <rect x="${n(x - s * 0.215)}" y="${n(sea - s * 0.1)}" width="${n(s * 0.4)}" height="${n(s * 0.06)}" fill="#e9efe4"/>
      <rect x="${n(x - s * 0.15)}" y="${n(sea - s * 0.15)}" width="${n(s * 0.22)}" height="${n(s * 0.052)}" fill="#d4ded3"/>
      <rect x="${n(x - s * 0.02)}" y="${n(sea - s * 0.22)}" width="${n(s * 0.055)}" height="${n(s * 0.075)}" fill="#c8543c"/>${windows}
      <path d="M${n(x)},${n(sea - s * 0.23)} q${n(-s * 0.1)},${n(-s * 0.08)} ${n(-s * 0.26)},${n(-s * 0.05)} q${n(-s * 0.14)},${n(-s * 0.05)} ${n(-s * 0.3)},0" stroke="#fff" stroke-width="${n(s * 0.035)}" stroke-linecap="round" fill="none" opacity=".16"/>
      <rect y="${n(sea - s * 0.05)}" width="${t.w}" height="${n(s * 0.16)}" fill="url(#mist)"/>`;
  },
  planet: (t) => {
    const [x, s] = [t.x, t.s];
    const y = t.h * 0.42;
    const r = s * 0.27;
    const ring = (k: number, width: number, opacity: number) =>
      `<ellipse cx="${n(x)}" cy="${n(y)}" rx="${n(r * k)}" ry="${n(r * k * 0.26)}" fill="none" stroke="${t.light}" stroke-width="${n(s * width)}" opacity="${opacity}"/>`;
    const rings = ring(1.55, 0.03, 0.75) + ring(1.8, 0.012, 0.5) + ring(2, 0.022, 0.28);
    return `${stars(t, 260, 1)}${glow(x - r, y - r * 0.8, s * 0.7, 0.4)}
      <g transform="rotate(-16 ${n(x)} ${n(y)})">${rings}
      ${disc(x, y, r, "url(#ball)")}<g clip-path="url(#front)">${rings}</g></g>
      ${disc(x + s * 0.4, y + s * 0.3, s * 0.035, "#c9d3ea")}${disc(x + s * 0.412, y + s * 0.306, s * 0.032, t.sky, 'opacity=".6"')}
      <g transform="translate(${n(x - s * 0.33)} ${n(y + s * 0.36)}) rotate(14)" fill="#e8edf8"><rect x="${n(-s * 0.05)}" y="${n(-s * 0.012)}" width="${n(s * 0.1)}" height="${n(s * 0.024)}" rx="4"/>
      <rect x="${n(-s * 0.012)}" y="${n(-s * 0.07)}" width="${n(s * 0.024)}" height="${n(s * 0.14)}" fill="#7fa0e6"/><circle r="${n(s * 0.02)}" fill="${t.light}"/></g>
      <clipPath id="front"><rect x="${n(x - s)}" y="${n(y)}" width="${n(s * 2)}" height="${n(s)}"/></clipPath>`;
  },
  tower: (t) => {
    const [x, s] = [t.x, t.s];
    const base = t.h * 0.76;
    const top = base - s * 0.5;
    const waves = [0.1, 0.19, 0.29, 0.4, 0.52]
      .map(
        (r, i) =>
          `<circle cx="${n(x)}" cy="${n(top)}" r="${n(s * r)}" fill="none" stroke="${t.light}" stroke-width="${n(s * 0.007)}" opacity="${(0.8 - i * 0.14).toFixed(2)}"/>`,
      )
      .join("");
    const bars = Array.from({ length: 8 }, (_, i) => {
      const [y1, y2] = [top + (s * 0.5 * i) / 8, top + (s * 0.5 * (i + 1)) / 8];
      const [w1, w2] = [s * 0.012 * i * 0.9, s * 0.012 * (i + 1) * 0.9];
      return `M${n(x - w1)},${n(y1)} L${n(x + w2)},${n(y2)} M${n(x + w1)},${n(y1)} L${n(x - w2)},${n(y2)} M${n(x - w2)},${n(y2)} H${n(x + w2)}`;
    }).join(" ");
    return `${stars(t, 70, 0.4)}${glow(x - s * 0.2, base, s * 0.8)}${disc(x - s * 0.2, base - s * 0.02, s * 0.17, t.light)}${waves}
      <path d="${bars} M${n(x)},${n(top - s * 0.05)} V${n(top)}" stroke="${t.ground}" stroke-width="${n(s * 0.008)}" fill="none"/>
      <path d="M${n(x)},${n(top)} L${n(x + s * 0.088)},${n(base)} M${n(x)},${n(top)} L${n(x - s * 0.088)},${n(base)}" stroke="${t.ground}" stroke-width="${n(s * 0.012)}"/>
      ${disc(x, top - s * 0.05, s * 0.012, "#ff4b5c")}${glow(x, top - s * 0.05, s * 0.07)}
      ${hills(t, base + s * 0.02, s * 0.03, "#4a1a4f")}${hills(t, base + s * 0.08, s * 0.03, t.ground)}
      <rect x="${n(x + s * 0.12)}" y="${n(base - s * 0.045)}" width="${n(s * 0.13)}" height="${n(s * 0.09)}" fill="${t.ground}"/><path d="M${n(x + s * 0.105)},${n(base - s * 0.04)} l${n(s * 0.08)},${n(-s * 0.05)} l${n(s * 0.08)},${n(s * 0.05)} Z" fill="${t.ground}"/>
      <rect x="${n(x + s * 0.165)}" y="${n(base - s * 0.02)}" width="${n(s * 0.03)}" height="${n(s * 0.03)}" fill="${t.light}"/>`;
  },
  storm: (t) => {
    const [x, s] = [t.x, t.s];
    const base = t.h * 0.78;
    const cloud = Array.from({ length: 46 }, () => {
      const cx = x + (t.rnd() - 0.5) * s * 1.5;
      const depth = t.rnd();
      return disc(
        cx,
        t.h * 0.12 + s * (0.02 + depth * 0.22),
        s * (0.09 + t.rnd() * 0.12),
        depth > 0.55 ? "#26333f" : "#3a4c5a",
        `opacity="${(0.5 + t.rnd() * 0.4).toFixed(2)}"`,
      );
    }).join("");
    const bolt = `M${n(x)},${n(t.h * 0.3)} l${n(-s * 0.07)},${n(s * 0.17)} l${n(s * 0.06)},${n(-s * 0.015)} l${n(-s * 0.09)},${n(s * 0.2)} l${n(s * 0.03)},${n(-s * 0.005)} L${n(x - s * 0.11)},${n(base)} L${n(x + s * 0.03)},${n(base - s * 0.24)} l${n(-s * 0.045)},${n(s * 0.012)} l${n(s * 0.09)},${n(-s * 0.2)} Z`;
    return `${glow(x, base - s * 0.2, s * 0.8, 0.7)}${cloud}<path d="${bolt}" fill="${t.light}"/>${glow(x - s * 0.08, base, s * 0.3)}
      ${hills(t, base, s * 0.02, "#3c4a2a")}${hills(t, base + s * 0.05, s * 0.02, "#27331c")}
      <path d="M${n(x - s * 0.02)},${n(base + s * 0.03)} L${n(x + s * 0.03)},${n(base + s * 0.03)} L${n(x + s * 0.32)},${t.h} L${n(x - s * 0.2)},${t.h} Z" fill="#1a2016"/>
      <path d="M${n(x + s * 0.004)},${n(base + s * 0.05)} L${n(x + s * 0.05)},${t.h}" stroke="${t.light}" stroke-width="${n(s * 0.008)}" stroke-dasharray="${n(s * 0.03)} ${n(s * 0.03)}" opacity=".7"/>
      <g fill="#0a0d0a"><path d="M${n(x + s * 0.03)},${n(base + s * 0.115)} h${n(s * 0.13)} v${n(-s * 0.03)} q${n(-s * 0.01)},${n(-s * 0.04)} ${n(-s * 0.03)},${n(-s * 0.04)} h${n(-s * 0.07)} q${n(-s * 0.02)},0 ${n(-s * 0.03)},${n(s * 0.04)} Z"/></g>
      ${disc(x + s * 0.045, base + s * 0.095, s * 0.008, "#ff5b4d")}${disc(x + s * 0.145, base + s * 0.095, s * 0.008, "#ff5b4d")}`;
  },
  dunes: (t) => {
    const [x, s] = [t.x, t.s];
    const y = t.h * 0.36;
    const camel = (cx: number, cy: number, k: number) =>
      `<path transform="translate(${n(cx)} ${n(cy)}) scale(${n(k * s * 0.01)})" d="M0,0 V-4 Q1,-7 3,-6.4 Q4.4,-9.4 6,-6.4 Q8,-7 9,-4.6 Q10,-5 10.4,-8.6 L12.6,-8.8 L12.6,-7.8 L11.4,-7.6 Q11.2,-3.4 9,-3 V0 H8.2 V-3 H1 V0 Z" fill="#3a120f"/>`;
    return `${glow(x, y, s * 0.75)}${disc(x, y, s * 0.2, t.light)}
      ${hills(t, t.h * 0.6, s * 0.1, "#c2542f", 0.7)}${hills(t, t.h * 0.68, s * 0.07, "#9c3b25")}
      ${[-0.18, -0.02, 0.13].map((d, i) => camel(x + s * d, t.h * 0.685 + i * 3, 0.8)).join("")}
      ${hills(t, t.h * 0.78, s * 0.08, "#742a1c")}${hills(t, t.h * 0.88, s * 0.06, t.ground)}`;
  },
  reactor: (t) => {
    const [x, s] = [t.x, t.s];
    const base = t.h * 0.74;
    const tower = (cx: number, k: number, colour: string, shade: string) => {
      const [w, h] = [s * 0.17 * k, s * 0.42 * k];
      const body = (from: number) =>
        `M${n(cx + from * w)},${n(base)} Q${n(cx + from * w * 0.55)},${n(base - h * 0.6)} ${n(cx + from * w * 0.68)},${n(base - h)} H${n(cx + w * 0.68)} Q${n(cx + w * 0.55)},${n(base - h * 0.6)} ${n(cx + w)},${n(base)} Z`;
      const steam = Array.from({ length: 9 }, (_, i) =>
        disc(
          cx + s * (0.02 * i + (t.rnd() - 0.5) * 0.09),
          base - h - s * (0.02 + i * 0.045),
          s * (0.05 + i * 0.012) * k,
          "#fff",
          `opacity="${(0.5 - i * 0.045).toFixed(2)}"`,
        ),
      ).join("");
      return `${steam}<path d="${body(-1)}" fill="${colour}"/><path d="${body(0.15)}" fill="${shade}" opacity=".45"/>
        <ellipse cx="${n(cx)}" cy="${n(base - h)}" rx="${n(w * 0.68)}" ry="${n(w * 0.1)}" fill="${shade}"/>`;
    };
    return `${glow(x - s * 0.1, t.h * 0.4, s * 0.8)}${hills(t, base - s * 0.02, s * 0.08, "#7fae8a", 0.7)}
      ${tower(x + s * 0.2, 0.72, "#dfe9cf", "#4d8277")}${tower(x - s * 0.12, 1, "#f4f5df", "#3e746c")}
      ${hills(t, base + s * 0.03, s * 0.02, "#1d5a50")}${hills(t, base + s * 0.12, s * 0.03, t.ground)}
      ${Array.from({ length: 16 }, () => pine(t.rnd() * t.w, base + s * 0.16, s * (0.08 + t.rnd() * 0.07), t.ground)).join("")}`;
  },
  kites: (t) => {
    const [x, s] = [t.x, t.s];
    const hill = t.h * 0.82;
    const colours = ["#ff5f6d", "#ffc371", "#ffffff", "#8ee05e", "#ffd447", "#ff8fb1"];
    const kites = Array.from({ length: 11 }, (_, i) => {
      const kx = x + s * (((i % 4) - 1.5) * 0.22 + (t.rnd() - 0.5) * 0.12);
      const ky = t.h * 0.08 + s * (0.06 + Math.floor(i / 4) * 0.19 + t.rnd() * 0.1);
      const k = s * (0.035 + t.rnd() * 0.035);
      return `<path d="M${n(kx)},${n(ky + k)} Q${n((kx + x) / 2 + s * 0.08)},${n((ky + hill) / 2)} ${n(x)},${n(hill - s * 0.03)}" fill="none" stroke="#fff" stroke-width="${n(s * 0.0018)}" opacity=".55"/>
        <g transform="translate(${n(kx)} ${n(ky)}) rotate(${n((t.rnd() - 0.5) * 50)})"><path d="M0,${n(-k)} L${n(k * 0.75)},0 L0,${n(k * 1.3)} L${n(-k * 0.75)},0 Z" fill="${colours[i % 6]}"/>
        <path d="M0,${n(-k)} L${n(k * 0.75)},0 L0,${n(k * 1.3)} Z" fill="#000" opacity=".13"/><path d="M0,${n(k * 1.3)} q${n(k * 0.5)},${n(k * 0.5)} 0,${n(k)} q${n(-k * 0.5)},${n(k * 0.5)} 0,${n(k)}" fill="none" stroke="${colours[(i + 2) % 6]}" stroke-width="${n(k * 0.12)}"/></g>`;
    }).join("");
    const clouds = Array.from({ length: 5 }, (_, i) => {
      const [cx, cy] = [t.w * (0.1 + i * 0.2 + t.rnd() * 0.08), t.h * (0.16 + t.rnd() * 0.42)];
      return [0, 0.07, 0.14, 0.2]
        .map((d, j) =>
          disc(cx + s * d, cy - (j % 2) * s * 0.02, s * (0.035 + (j % 3) * 0.014), "#fff", 'opacity=".45"'),
        )
        .join("");
    }).join("");
    const friend = (d: number) =>
      `${disc(x + s * d, hill - s * 0.075, s * 0.013, "#12302a")}<path d="M${n(x + s * d)},${n(hill - s * 0.064)} l${n(s * 0.017)},${n(s * 0.075)} h${n(-s * 0.034)} Z" fill="#12302a"/>`;
    return `${clouds}${kites}${hills(t, hill - s * 0.02, s * 0.05, "#4fa27a", 0.8)}
      <path d="M0,${n(hill + s * 0.12)} Q${n(x)},${n(hill - s * 0.13)} ${t.w},${n(hill + s * 0.14)} V${t.h} H0 Z" fill="#2c7a5a"/>${friend(-0.02)}${friend(0.025)}${hills(t, hill + s * 0.14, s * 0.02, t.ground)}`;
  },
  pines: (t) => {
    const [x, s] = [t.x, t.s];
    /** `free`: how far the trees keep away from the cabin */
    const row = (y: number, count: number, height: number, colour: string, free = 0) =>
      Array.from({ length: count }, (_, i) => {
        const at = ((i + t.rnd()) / count) * t.w;
        const tree = pine(at, y + t.rnd() * s * 0.03, height * (0.7 + t.rnd() * 0.5), colour);
        return Math.abs(at - x) < free ? "" : tree;
      }).join("");
    const many = Math.round((t.w / t.s) * 14);
    const y = t.h * 0.75;
    return `${stars(t, 120, 0.45)}${glow(x, t.h * 0.28, s * 0.5)}${disc(x, t.h * 0.28, s * 0.085, t.light)}
      ${hills(t, t.h * 0.5, s * 0.13, "#2a6c8c", 0.6)}${row(t.h * 0.62, many, s * 0.17, "#1d5674")}<rect y="${n(t.h * 0.5)}" width="${t.w}" height="${n(s * 0.2)}" fill="url(#mist)"/>
      ${row(t.h * 0.72, many, s * 0.24, "#113c55")}
      <path d="M${n(x - s * 0.09)},${n(y)} v${n(-s * 0.09)} l${n(s * 0.09)},${n(-s * 0.075)} l${n(s * 0.09)},${n(s * 0.075)} v${n(s * 0.09)} Z" fill="#08192a"/>
      <rect x="${n(x - s * 0.045)}" y="${n(y - s * 0.07)}" width="${n(s * 0.035)}" height="${n(s * 0.035)}" fill="#ffcf7d"/><rect x="${n(x + s * 0.012)}" y="${n(y - s * 0.07)}" width="${n(s * 0.035)}" height="${n(s * 0.07)}" fill="#ffcf7d"/>${glow(x, y - s * 0.05, s * 0.16, 0.55)}
      ${hills(t, t.h * 0.77, s * 0.015, "#0a2438")}
      ${row(t.h * 0.93, Math.round(many * 0.8), s * 0.3, t.ground, s * 0.16)}<rect y="${n(t.h * 0.92)}" width="${t.w}" height="${n(t.h * 0.08)}" fill="${t.ground}"/>`;
  },
  station: (t) => {
    const [x, s] = [t.x, t.s];
    const y = t.h * 0.72;
    const aurora = [0, 1, 2]
      .map((i) => {
        const top = t.h * (0.1 + i * 0.09);
        return `<path d="M0,${n(top + s * 0.1)} C${n(t.w * 0.25)},${n(top - s * 0.1)} ${n(t.w * 0.45)},${n(top + s * 0.25)} ${n(t.w * 0.65)},${n(top + s * 0.04)} S${n(t.w * 0.9)},${n(top - s * 0.04)} ${t.w},${n(top + s * 0.06)} V${n(top + s * 0.4)} H0 Z" fill="url(#aurora)" opacity="${(0.75 - i * 0.2).toFixed(2)}"/>`;
      })
      .join("");
    const r = s * 0.2;
    const ribs = [-0.62, -0.25, 0.25, 0.62]
      .map((k) => `M${n(x + r * k)},${n(y)} Q${n(x + r * k * 0.9)},${n(y - r * 0.75)} ${n(x)},${n(y - r)}`)
      .join(" ");
    const leaves = Array.from({ length: 13 }, (_, i) => {
      const lx = x + r * (-0.78 + (i / 12) * 1.56);
      const h = r * (0.25 + t.rnd() * 0.42) * (1 - Math.abs(i - 6) / 11);
      return `<path d="M${n(lx)},${n(y)} q${n(-r * 0.12)},${n(-h * 0.6)} 0,${n(-h)} q${n(r * 0.12)},${n(h * 0.4)} 0,${n(h)}" fill="${i % 2 ? "#1c6b52" : "#2f9a6c"}"/>`;
    }).join("");
    return `${stars(t, 150, 0.55)}${aurora}${hills(t, t.h * 0.62, s * 0.14, "#4c49a0", 0.75)}${hills(t, t.h * 0.67, s * 0.09, "#8f9be0", 0.55)}
      ${glow(x, y - r * 0.4, s * 0.5, 0.75)}
      <path d="M${n(x - r)},${n(y)} A${n(r)},${n(r)} 0 0 1 ${n(x + r)},${n(y)} Z" fill="#d9fff1" opacity=".5"/>${leaves}
      <path d="M${n(x - r)},${n(y)} A${n(r)},${n(r)} 0 0 1 ${n(x + r)},${n(y)} ${ribs} M${n(x - r * 0.86)},${n(y - r * 0.5)} H${n(x + r * 0.86)}" fill="none" stroke="#effffa" stroke-width="${n(s * 0.006)}"/>
      <rect x="${n(x + r)}" y="${n(y - r * 0.32)}" width="${n(r * 0.7)}" height="${n(r * 0.32)}" fill="#1a1d44"/><rect x="${n(x + r * 1.3)}" y="${n(y - r * 0.22)}" width="${n(r * 0.16)}" height="${n(r * 0.12)}" fill="#ffcf7d"/>
      <rect y="${n(y)}" width="${t.w}" height="${n(t.h - y)}" fill="#c9d2f5"/><rect y="${n(y)}" width="${t.w}" height="${n(t.h - y)}" fill="url(#ice)"/>
      ${hills(t, t.h * 0.9, s * 0.04, t.ground)}`;
  },
  street: (t) => {
    const s = t.s;
    const y = t.h * 0.8;
    const count = Math.max(5, Math.round((t.w / s) * 5.5));
    const w = t.w / count;
    const houses = Array.from({ length: count }, (_, i) => {
      const [hx, h] = [i * w, s * (0.34 + t.rnd() * 0.16)];
      const colour = ["#2c1d38", "#3a2338", "#261a33", "#432a3c"][Math.floor(t.rnd() * 4)];
      const windows = [0, 1, 2]
        .flatMap((r) => [0.2, 0.6].map((c) => ({ r, c, on: t.rnd() > 0.52 })))
        .filter((o) => h - s * (0.06 + o.r * 0.1) > s * 0.12)
        .map(
          (o) =>
            `<rect x="${n(hx + w * o.c)}" y="${n(y - h + s * (0.05 + o.r * 0.1))}" width="${n(w * 0.2)}" height="${n(s * 0.05)}" fill="${o.on ? t.light : "#120c1c"}" opacity="${o.on ? 0.95 : 0.8}"/>`,
        )
        .join("");
      return `<path d="M${n(hx)},${n(y)} V${n(y - h)} L${n(hx + w / 2)},${n(y - h - s * 0.075)} L${n(hx + w)},${n(y - h)} V${n(y)} Z" fill="${colour}"/>
        <rect x="${n(hx + w * 0.72)}" y="${n(y - h - s * 0.08)}" width="${n(w * 0.1)}" height="${n(s * 0.07)}" fill="${colour}"/>${windows}<path d="M${n(hx + w * 0.4)},${n(y)} v${n(-s * 0.075)} h${n(w * 0.22)} v${n(s * 0.075)} Z" fill="#0f0a18"/>`;
    }).join("");
    const lamp = t.x + s * 0.16;
    return `${stars(t, 90, 0.35)}${glow(t.x, y - s * 0.3, s * 0.85, 0.65)}${disc(t.x - s * 0.22, t.h * 0.16, s * 0.055, "#fbe9cf")}${houses}
      <rect y="${n(y)}" width="${t.w}" height="${n(t.h - y)}" fill="${t.ground}"/>
      <path d="M${n(lamp)},${n(y + s * 0.05)} V${n(y - s * 0.28)} q0,${n(-s * 0.03)} ${n(-s * 0.04)},${n(-s * 0.03)}" stroke="#08060d" stroke-width="${n(s * 0.011)}" fill="none"/>
      ${glow(lamp - s * 0.045, y - s * 0.3, s * 0.26)}${disc(lamp - s * 0.045, y - s * 0.3, s * 0.014, "#fff6d6")}
      <ellipse cx="${n(lamp - s * 0.045)}" cy="${n(y + s * 0.055)}" rx="${n(s * 0.24)}" ry="${n(s * 0.028)}" fill="${t.light}" opacity=".28"/>
      <path d="M${n(lamp - s * 0.09)},${n(y + s * 0.05)} l${n(s * 0.018)},${n(-s * 0.09)} l${n(s * 0.018)},${n(s * 0.09)} Z" fill="#08060d"/>${disc(lamp - s * 0.072, y - s * 0.048, s * 0.014, "#08060d")}`;
  },
};

const SIZES = { poster: [600, 900], backdrop: [1920, 1080], still: [960, 540] } as const;
export type Shape = keyof typeof SIZES;

/** A name in lines of at most `most` letters, unless a single word is longer. */
function words(name: string, most: number): string[] {
  const lines: string[] = [];
  for (const w of name.split(" ")) {
    const longer = `${lines.at(-1)} ${w}`;
    if (lines.length && longer.length <= most) lines[lines.length - 1] = longer;
    else lines.push(w);
  }
  return lines;
}

/** One picture as an SVG document. `variant` moves the stars and hills: the stills of a series' episodes. */
export function draw(title: Title, shape: Shape, variant = 0): { svg: string; width: number; height: number } {
  const [w, h] = SIZES[shape];
  const [sky, bottom, light, ground] = title.colours;
  const rnd = random(`${title.name}${variant || ""}`);
  const x = shape === "poster" ? w / 2 : w * ([0.7, 0.45, 0.58, 0.38][variant % 4] ?? 0.5);
  const t: Stage = {
    w,
    h: shape === "poster" ? h * 0.92 : h,
    x,
    s: shape === "poster" ? w : h * 0.95,
    rnd,
    sky,
    glow: bottom,
    light,
    ground,
  };
  // two kinds of lettering, so that a wall of posters does not look like one series
  const thin = title.name.length % 2 === 0;
  const lines = words(title.name.toUpperCase(), 11);
  const size = Math.min(thin ? 62 : 76, (thin ? 640 : 800) / Math.max(...lines.map((l) => l.length)));
  const lettering =
    shape === "poster"
      ? `<rect y="${h * 0.6}" width="${w}" height="${h * 0.4}" fill="url(#foot)"/><g fill="#fff" text-anchor="middle" font-family="Geist" font-weight="${thin ? 400 : 850}" letter-spacing="${thin ? 7 : -1}">${lines
          .map(
            (l, i) =>
              `<text x="${w / 2 + (thin ? 3 : 0)}" y="${n(h - 78 - (lines.length - 1 - i) * size * (thin ? 1.12 : 0.96))}" font-size="${n(size)}">${l}</text>`,
          )
          .join("")}</g>`
      : "";
  const stops = (...s: [number, string, number][]) =>
    s.map(([at, c, o]) => `<stop offset="${at}" stop-color="${c}" stop-opacity="${o}"/>`).join("");
  const down = 'x1="0" y1="0" x2="0" y2="1"';
  return {
    width: w,
    height: h,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs>
      <linearGradient id="sky" ${down}>${stops([0, sky, 1], [0.78, bottom, 1])}</linearGradient>
      <radialGradient id="light">${stops([0, light, 0.85], [0.35, light, 0.32], [1, light, 0])}</radialGradient>
      <radialGradient id="ball" cx=".3" cy=".28" r=".85">${stops([0, "#ffd9b0", 1], [0.35, light, 1], [1, "#4a1d4f", 1])}</radialGradient>
      <linearGradient id="beamL" x1="1" x2="0">${stops([0, "#fff6d6", 0.75], [1, "#fff6d6", 0])}</linearGradient>
      <linearGradient id="beamR">${stops([0, "#fff6d6", 0.6], [1, "#fff6d6", 0])}</linearGradient>
      <linearGradient id="sea" ${down}>${stops([0, bottom, 0.55], [1, sky, 0.35])}</linearGradient>
      <linearGradient id="mist" ${down}>${stops([0, "#fff", 0], [0.5, "#fff", 0.22], [1, "#fff", 0])}</linearGradient>
      <linearGradient id="ice" ${down}>${stops([0, light, 0.25], [1, sky, 0.85])}</linearGradient>
      <linearGradient id="aurora" ${down}>${stops([0, light, 0.75], [1, light, 0])}</linearGradient>
      <linearGradient id="foot" ${down}>${stops([0, ground, 0], [1, ground, 0.92])}</linearGradient>
      <radialGradient id="edge" r=".8">${stops([0.55, "#000", 0], [1, "#000", 0.5])}</radialGradient>
      <filter id="grain"><feTurbulence type="fractalNoise" baseFrequency=".8" numOctaves="2"/><feColorMatrix type="saturate" values="0"/></filter></defs>
      <rect width="${w}" height="${h}" fill="url(#sky)"/><rect y="${t.h - 1}" width="${w}" height="${h - t.h + 1}" fill="${ground}"/>${SCENES[title.scene](t)}
      <rect width="${w}" height="${h}" fill="url(#edge)"/><rect width="${w}" height="${h}" filter="url(#grain)" opacity=".07"/>
      ${lettering}</svg>`,
  };
}
