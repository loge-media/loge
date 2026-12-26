// What `loge doctor` knows about each check beyond ok and detail: the area it belongs to and the panel action that may
// fix it. Shared by the server (src/doctor.ts) and the panel page (web/src/routes/_app/doctor.tsx), so no server imports.

import { serviceName } from "./plugins/meta.ts";

/** Where a check belongs, in the order the panel and the support report show them. */
export const AREAS = [
  { id: "services", title: "Services" },
  { id: "storage", title: "Storage" },
  { id: "permissions", title: "Permissions" },
  { id: "sources", title: "Sources" },
  { id: "accounts", title: "Accounts" },
  { id: "playback", title: "Playback test" },
  { id: "runs", title: "Runs and jobs" },
  { id: "system", title: "Docker and Loge" },
] as const;
export type Area = (typeof AREAS)[number]["id"];

/** Panel pages a fix can open. Opening a page changes nothing. */
export type FixPage =
  | "/start"
  | "/storage"
  | "/access"
  | "/sources"
  | "/language"
  | "/adopt"
  | "/services"
  | "/updates";

/**
 * An existing panel action that may fix a check. The panel only offers it: nothing runs before the person picks it and
 * confirms. None of them starts, stops or recreates a container the user adopted.
 */
export type Fix =
  | { kind: "apply" }
  | { kind: "test" }
  /** a Loge-managed container (the restart route refuses any other) */
  | { kind: "restart"; service: string }
  | { kind: "job"; job: string }
  | { kind: "page"; to: FixPage };

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  area: Area;
  /** neither passed nor failed: not checked yet, or not from here (ok stays true, so the exit code does not change) */
  unknown?: boolean;
  fix?: Fix;
}

/** A check's name for a person: the service in it by its role. `name` itself keeps the id, for `loge doctor --json`. */
export function checkTitle(name: string): string {
  const [, kind, id = "", rest = ""] = /^(Service|Adopted|Last run:) ([a-z0-9-]+)( \/ .*)?$/.exec(name) ?? [];
  if (kind === "Service" && !rest) return serviceName(id);
  if (kind === "Adopted" && !rest) return `${serviceName(id)}, your own`;
  return kind === "Last run:" && rest ? `Last run: ${serviceName(id)}${rest}` : name;
}

const PAGE_TITLES: Record<FixPage, string> = {
  "/start": "Settings",
  "/storage": "Storage",
  "/access": "Access",
  "/sources": "Sources",
  "/language": "Language and region",
  "/adopt": "Existing stack",
  "/services": "Services",
  "/updates": "Updates",
};

/** The button text of a fix. */
export function fixLabel(f: Fix): string {
  switch (f.kind) {
    case "apply":
      return "Run Apply";
    case "test":
      return "Run the final test";
    case "restart":
      return `Restart ${serviceName(f.service)}`;
    case "job":
      return "Run the job now";
    case "page":
      return `Open ${PAGE_TITLES[f.to]}`;
  }
}

/** What a fix changes, said before it runs. Undefined for a page, which changes nothing by being opened. */
export function fixEffect(f: Fix): string | undefined {
  switch (f.kind) {
    case "apply":
      return "Apply brings Loge's own containers in line with the settings: it may pull images and create, recreate or restart them. Containers you adopted are not started, stopped or recreated.";
    case "test":
      return "The final test runs Apply once more, checks every service and, with streaming, plays a public-domain title. Containers you adopted are not started, stopped or recreated.";
    case "restart":
      return `Loge restarts ${serviceName(f.service)}. Whatever plays through it stops for a moment.`;
    case "job":
      return "The job runs once now, as it would on its schedule.";
    case "page":
      return undefined;
  }
}
