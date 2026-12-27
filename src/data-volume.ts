// Whether Loge's settings would be left behind with the container. The image declares VOLUME /data, so a start without
// `-v loge-data:/data` works, in a volume Docker names with 64 hex digits; the next container gets a new, empty one.
import { existsSync } from "node:fs";
import type { Docker } from "./docker.ts";
import { selfId } from "./reconcile.ts";

/** True only for such a volume; a named volume, a folder of the host and a Loge outside a container are fine. */
export async function inUnnamedVolume(
  docker: Pick<Docker, "inspect">,
  dataDir: string,
  contained = existsSync("/.dockerenv"),
): Promise<boolean> {
  if (!contained) return false;
  const trim = (p: string) => p.replace(/\/+$/, "");
  const mount = (await docker.inspect(selfId()))?.Mounts?.find((m) => trim(m.Destination) === trim(dataDir));
  return mount?.Type === "volume" && /^[0-9a-f]{64}$/.test(mount.Name ?? "");
}

export const unnamedVolumeNote = (dataDir: string) =>
  `Loge was started without "-v loge-data:${dataDir}", so its settings, accounts and keys are in a volume without a name. ` +
  "A new container starts empty, and `docker volume prune` can delete the old volume. Loge keeps running; how to move " +
  "the settings to a named volume: https://github.com/loge-media/loge/blob/master/docs/backup.md#settings-in-a-volume-without-a-name";
