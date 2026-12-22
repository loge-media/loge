import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { ItemDetail, Version } from "../../../../src/player/contracts.ts";
import { api } from "../../lib/api.ts";
import { itemQuery } from "./queries.ts";

/** Only for who stays on the page: every stream looked into is a question to the debrid service. */
const STAYS_MS = 2_000;

/**
 * Has the server look into the stream "Play" would start, so that it starts at once: a film's chosen version, or a
 * series' next episode, whose versions are asked for first. Files in the library need none of it.
 */
export function useWarmStream(
  item: ItemDetail,
  version: Version | undefined,
  choose: (item: ItemDetail) => Version | undefined,
): void {
  const qc = useQueryClient();
  const episodeId = item.kind === "Series" ? item.playTarget?.id : undefined;
  const versionId = version?.origin === "stream" ? version.id : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `choose` is a new function at every render
  useEffect(() => {
    if (!episodeId && !versionId) return;
    let left = false;
    const warm = async () => {
      if (!episodeId) return versionId ? api.warm(item.id, versionId) : undefined;
      const episode = await qc.fetchQuery(itemQuery(episodeId));
      const v = choose(episode);
      return !left && v?.origin === "stream" ? api.warm(episode.id, v.id) : undefined;
    };
    const timer = setTimeout(() => void warm().catch(() => undefined), STAYS_MS);
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [qc, item.id, episodeId, versionId]);
}
