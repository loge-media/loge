import { Link } from "@tanstack/react-router";
import type { Person, PersonJob } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import type { Translator } from "../../i18n/translate.ts";
import { sized } from "../../lib/image.ts";
import { useConfig } from "../shell/config.ts";
import { personPreviewKey, rememberPreview } from "./preview.ts";

/** Someone in a title's cast and crew; leads to their page where the server has one. */
export function PersonCard({ person: p }: { person: Person }) {
  const { t } = useT();
  const { people } = useConfig();
  const role = p.kind === "director" ? t("item.director") : p.kind === "writer" ? t("item.writer") : p.role;
  const inner = (
    <>
      <div className="mx-auto size-20 overflow-hidden rounded-pill bg-surface-3 ring-1 ring-line-faint transition-transform duration-200 group-hover:scale-[1.05] motion-reduce:transition-none">
        {p.image ? (
          <img src={sized(p.image, 160)} alt="" loading="lazy" className="size-full object-cover" />
        ) : (
          <span aria-hidden="true" className="grid size-full place-items-center text-lg font-bold text-ink-3">
            {Array.from(p.name)[0] ?? "?"}
          </span>
        )}
      </div>
      <p className="mt-2 line-clamp-2 text-xs font-semibold">{p.name}</p>
      {role && <p className="line-clamp-1 text-xs text-ink-3">{role}</p>}
    </>
  );
  return (
    <li className="w-[96px] shrink-0 snap-start text-center">
      {people ? (
        <Link
          to="/person/$id"
          params={{ id: p.id }}
          // the ring stays inside the row, which cuts off what stands out above it
          className="group block rounded-lg pt-1 -outline-offset-2"
          onClick={() => rememberPreview(personPreviewKey(p.id), { name: p.name, year: null, poster: p.image })}
        >
          {inner}
        </Link>
      ) : (
        inner
      )}
    </li>
  );
}

/** "2012 · Captain" or "2019 · Director": the line below a title on someone's page. */
export function creditLine(
  x: { year: number | null; jobs: PersonJob[]; role: string | null; kind: string },
  { t }: Translator,
): string {
  const did = [
    ...(x.jobs.includes("director") ? [t("item.director")] : []),
    ...(x.jobs.includes("writer") ? [t("item.writer")] : []),
    ...(x.role ? [x.role] : []),
  ];
  return [x.year ?? (x.kind === "Series" ? t("meta.series") : null), did.join(", ")].filter(Boolean).join(" · ");
}
