import { Clapperboard, Tv } from "lucide-react";
import { useState } from "react";
import { cn } from "../lib/cn.ts";

// Poster or still with a designed stand-in: when a title has no artwork, or the image fails to load, a generated
// card (colour from the title, big type) replaces the browser's broken-image look.

function hue(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h % 360;
}

export function GeneratedArt({
  name,
  sub,
  kind = "film",
  wide = false,
}: {
  name: string;
  sub?: string | null;
  kind?: "film" | "series";
  wide?: boolean;
}) {
  const h = hue(name);
  const Icon = kind === "series" ? Tv : Clapperboard;
  return (
    <div
      aria-hidden="true"
      className="@container absolute inset-0 flex flex-col justify-between overflow-hidden p-[9%]"
      style={{
        background: `radial-gradient(120% 90% at 85% 10%, hsl(${(h + 40) % 360} 55% 34% / 0.9), transparent 60%), linear-gradient(160deg, hsl(${h} 42% 22%), hsl(${(h + 300) % 360} 48% 9%))`,
      }}
    >
      <Icon className="size-[clamp(16px,14%,28px)] text-[rgba(255,255,255,0.55)]" strokeWidth={1.6} />
      <div className="min-w-0">
        <p
          className={cn(
            "font-heavy leading-[1.02] tracking-tight text-balance wrap-anywhere text-white",
            // sized by the tile, not the window: the same fallback sits in a 64 px request row and a 340 px card
            wide ? "line-clamp-2 text-[clamp(0.8rem,7cqi,1.5rem)]" : "line-clamp-4 text-[clamp(0.6rem,14cqi,1.35rem)]",
          )}
        >
          {name}
        </p>
        {sub && (
          <p className="mt-1.5 text-[clamp(0.6rem,7cqi,0.75rem)] font-semibold text-[rgba(255,255,255,0.65)]">{sub}</p>
        )}
      </div>
    </div>
  );
}

export function Artwork({
  src,
  srcSet,
  sizes,
  name,
  sub,
  kind,
  wide,
  className,
}: {
  src: string | undefined;
  srcSet?: string | undefined;
  sizes?: string;
  name: string;
  sub?: string | null;
  kind?: "film" | "series";
  wide?: boolean;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <GeneratedArt name={name} sub={sub ?? null} kind={kind ?? "film"} wide={wide ?? false} />;
  return (
    <img
      src={src}
      srcSet={srcSet}
      sizes={sizes}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className={cn("absolute inset-0 size-full object-cover", className)}
    />
  );
}
