// Loge's own image, for the containers that run Loge's code next to the controller (the player, docs/player.md §2.1).
// It is the controller's image **id**, so every update recreates them on the new release and a rollback puts them back.
// Planning (`services()`) is synchronous, so the id is looked up once before a run and kept here.
import { existsSync } from "node:fs";
import { versions } from "./catalog.ts";
import type { Docker } from "./docker.ts";
import { selfId } from "./reconcile.ts";

let found: string | null | undefined;

/** The image the player runs from; undefined while unknown or when there is none (development without LOGE_PLAYER_IMAGE). */
export function ownImage(): string | undefined {
  return process.env.LOGE_PLAYER_IMAGE || found || undefined;
}

/**
 * Look the controller's own image id up (once per process). Outside a container there is none: `LOGE_PLAYER_IMAGE`
 * names one for development. In a container a failed lookup throws, so a run never plans without the player by mistake
 * (that would remove its container).
 */
export async function resolveOwnImage(docker: Pick<Docker, "inspect">): Promise<string | undefined> {
  if (process.env.LOGE_PLAYER_IMAGE) return process.env.LOGE_PLAYER_IMAGE;
  if (found !== undefined) return found ?? undefined;
  if (!existsSync("/.dockerenv")) {
    found = null;
    return undefined;
  }
  const me = (await docker.inspect(selfId())) as { Image?: string } | undefined;
  if (!me?.Image) throw new Error("cannot find Loge's own container to start the player from its image");
  found = me.Image;
  return found;
}

/** "Loge 0.2.2" for the controller's own image, which Docker lists by its id only; undefined for any other image. */
export const ownImageName = (image: string): string | undefined =>
  image.startsWith("sha256:") && image === ownImage() ? `Loge ${versions.loge}` : undefined;

/** Why the player has no container (for the run), or undefined when it has its image. */
export const ownImageMissing = (): string | undefined =>
  ownImage()
    ? undefined
    : "Loge runs outside a container here and has no image to start the player from; set LOGE_PLAYER_IMAGE";

/** Tests only. */
export function setOwnImageForTest(id: string | null | undefined): void {
  found = id;
}
