import { type CSSProperties, useState } from "react";
import { cn } from "../lib/cn.ts";

// A wall of abstract posters that stands in for backdrop art before sign-in and on an empty Start page.
const MOODS: ReadonlyArray<{ top: string; bottom: string; glow: string }> = [
  { top: "#1d3d72", bottom: "#0a1122", glow: "111, 182, 255" },
  { top: "#5c1d2a", bottom: "#13070b", glow: "255, 95, 109" },
  { top: "#6a4718", bottom: "#140d05", glow: "255, 195, 113" },
  { top: "#1d4a37", bottom: "#06110c", glow: "142, 224, 94" },
  { top: "#3a2a5f", bottom: "#0c0916", glow: "180, 156, 255" },
  { top: "#174750", bottom: "#051114", glow: "127, 214, 224" },
  { top: "#45474f", bottom: "#0d0e11", glow: "217, 221, 230" },
  { top: "#622e12", bottom: "#130804", glow: "255, 154, 74" },
];

/** Background for tile `i` of a wall or rail; `dim` (0–1) fades it towards the canvas for ghost tiles. */
export function moodBackground(i: number, row = 0, dim = 0): string {
  const mood = MOODS[(i * 5 + row * 3) % MOODS.length] as (typeof MOODS)[number];
  const lit = (i * 7 + row) % 5 === 0;
  const glow = (lit ? 0.62 : 0.4) * (1 - dim);
  const veil = `rgba(10, 11, 15, ${dim})`;
  return [
    `linear-gradient(${veil}, ${veil})`,
    `radial-gradient(120% 80% at ${20 + ((i * 13) % 60)}% 0%, rgba(${mood.glow}, ${glow}), rgba(${mood.glow}, 0) 62%)`,
    `linear-gradient(165deg, ${mood.top}, ${mood.bottom})`,
  ].join(", ");
}

export interface PosterWallProps {
  columns: number;
  rows: number;
  /** Extra transform before the Ken Burns drift, e.g. a slight 3D tilt. */
  tilt?: string;
  className?: string;
  gridClassName?: string;
  /** Real posters for the tiles, as many as there are; the colours stay below them. */
  posters?: string[];
}

export function PosterWall({ columns, rows, tilt, className, gridClassName, posters = [] }: PosterWallProps) {
  const tiles = Array.from({ length: columns * rows }, (_, i) => {
    const row = Math.floor(i / columns);
    const style: CSSProperties = { background: moodBackground(i, row) };
    const poster = posters.length > 0 ? posters[i % posters.length] : undefined;
    return { key: i, style, poster, titled: !poster && i % 3 !== 1, short: i % 2 === 0 };
  });

  const gridStyle = {
    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
    ...(tilt ? { "--lg-wall-transform": tilt } : {}),
  } as CSSProperties;

  return (
    <div aria-hidden="true" className={cn("lg-wall", className)}>
      <div className={cn("lg-wall-grid lg-kenburns", gridClassName)} style={gridStyle}>
        {tiles.map((t) => (
          <div key={t.key} className="lg-wall-tile" style={t.style}>
            {t.poster && <WallPoster src={t.poster} />}
            {t.titled && (
              <span className="lg-wall-title">
                <i style={{ width: t.short ? "62%" : "80%" }} />
                <i style={{ width: t.short ? "40%" : "52%" }} />
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Fades in once it is there; one that does not come leaves the colours. */
function WallPoster({ src }: { src: string }) {
  const [shown, setShown] = useState(false);
  return (
    <img
      src={src}
      alt=""
      decoding="async"
      onLoad={() => setShown(true)}
      className={cn(
        "absolute inset-0 size-full object-cover transition-opacity duration-700 motion-reduce:transition-none",
        !shown && "opacity-0",
      )}
    />
  );
}
