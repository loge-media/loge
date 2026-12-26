import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { ItemDetail, Version } from "../../../../src/player/contracts.ts";
import { api } from "../../lib/api.ts";
import { sourceOf } from "../player/start-tracks.ts";
import { itemKey } from "./queries.ts";

/** Only for who stays on the page: every stream looked into is a question to the debrid service. */
const STAYS_MS = 2_000;
/** What a look finds can put another stream first, which is looked into then: so many in a row, unless someone picks. */
const IN_A_ROW = 2;

/** Whether somebody has stayed on this page. */
export function useStays(): boolean {
  const [stays, setStays] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setStays(true), STAYS_MS);
    return () => clearTimeout(timer);
  }, []);
  return stays;
}

/**
 * Has the server look into the stream "Play" would start, so that it starts at once and the page can say which languages
 * it has. Files in the library need none of it. `picks` changes when the user picks something on the page.
 */
export function useWarmStream(
  item: ItemDetail | undefined,
  version: Version | undefined,
  stays: boolean,
  picks: string,
): void {
  const qc = useQueryClient();
  const looked = useRef(new Set<string>());
  const row = useRef({ picks, count: 0 });
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const itemId = item?.id;
  const versionId = version?.origin === "stream" ? version.id : undefined;
  const asks = version ? sourceOf(version) !== "tracks" : false;
  useEffect(() => {
    if (!stays || !itemId || !versionId || looked.current.has(versionId)) return;
    if (row.current.picks !== picks) row.current = { picks, count: 0 };
    if (row.current.count >= IN_A_ROW) return;
    const look = async () => {
      looked.current.add(versionId);
      row.current.count += 1;
      await api.warm(itemId, versionId);
      if (asks && here.current) await qc.invalidateQueries({ queryKey: itemKey(itemId), exact: true });
    };
    // Who goes through the versions does not mean every one of them.
    const timer = setTimeout(() => void look().catch(() => undefined), looked.current.size ? STAYS_MS : 0);
    return () => clearTimeout(timer);
  }, [qc, itemId, versionId, asks, stays, picks]);
}
