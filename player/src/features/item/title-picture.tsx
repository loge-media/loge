import { useState } from "react";
import { cn } from "../../lib/cn.ts";
import { sized, srcSet } from "../../lib/image.ts";

/**
 * The picture behind the head of a title's page. It has a height of its own: with that of the text over it, it grew by a
 * step each time a line was added, which looked like a zoom. One for the page before and after its details, so it
 * stays; the poster, which its card had loaded already, stands in until the large picture is there.
 */
export function TitlePicture({ backdrop, poster }: { backdrop: string | null; poster: string | null }) {
  const src = sized(backdrop, 1920, 78);
  const [loaded, setLoaded] = useState<string>();
  const there = src !== undefined && loaded === src;
  return (
    <div data-title-picture className="absolute inset-x-0 top-0 -z-10 h-[clamp(460px,72vh,760px)] overflow-hidden">
      {poster && (
        <img
          key={poster}
          // The size its card had, as the browser picks it there: then it is here already.
          src={sized(poster, 360)}
          srcSet={srcSet(poster, [240, 360, 480])}
          sizes="176px"
          alt=""
          className="absolute inset-0 size-full scale-110 object-cover opacity-60 blur-2xl"
        />
      )}
      {src && (
        <img
          key={src}
          // One the browser still has is there with the page.
          ref={(img) => {
            if (img?.complete && img.naturalWidth > 0) setLoaded(src);
          }}
          onLoad={() => setLoaded(src)}
          src={src}
          alt=""
          className={cn(
            "absolute inset-0 size-full object-cover object-[70%_20%] transition-opacity duration-(--lg-duration-slow)",
            !there && "opacity-0",
          )}
        />
      )}
      <div className="lg-hero-scrim" />
    </div>
  );
}

/** Its name, as the picture that films have for it where there is one. That has its height before it is there. */
export function TitleName({ name, logo }: { name: string; logo: string | null }) {
  if (!logo)
    return (
      <h1 className="text-display leading-[1.02] font-black tracking-tighter text-balance wrap-anywhere">{name}</h1>
    );
  return (
    <>
      <img
        src={sized(logo, 800, 90)}
        alt=""
        className="h-[clamp(72px,12vw,150px)] w-auto max-w-[min(520px,80vw)] object-scale-down object-left-bottom"
      />
      <h1 className="sr-only">{name}</h1>
    </>
  );
}

/**
 * The head of the page. Its text starts at the same place with and without the details and grows downwards. On a large
 * window that is so far up that an ordinary text ends where the picture does.
 */
export const TITLE_HEAD =
  "relative isolate flex min-h-[clamp(460px,72vh,760px)] items-start pt-[calc(160px+var(--lg-topbar-inset))] pr-(--lg-gutter-r) pb-8 pl-(--lg-gutter-l) md:pt-[max(160px+var(--lg-topbar-inset),clamp(460px,72vh,760px)-440px)]";
