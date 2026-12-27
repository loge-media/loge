// What Jellyfin's encoder does for a playback: how fast it is, for the buffering hint, and whether it gets on at all, for a
// piece that takes long (docs/player.md §2.7e).
import type { Context } from "hono";
import { z } from "zod";
import { asUser } from "./as-user.ts";
import { plainId } from "./jellyfin.ts";
import type { AppEnv, Services } from "./services.ts";

const TranscodingSchema = z.object({
  Framerate: z.number().nullish(),
  /** how far into the film it is, 0 to 100; null until the first picture is through */
  CompletionPercentage: z.number().nullish(),
  IsVideoDirect: z.boolean().nullish(),
  HardwareAccelerationType: z.string().nullish(),
});
export type Transcoding = z.infer<typeof TranscodingSchema>;

/**
 * `GET /Sessions`, only the fields read here. Jellyfin 12.2's `PlayState` has `MediaSourceId` and `PlayMethod` but no
 * `PlaySessionId` (seen on a real 12.2), so a session is known by its device and the item it plays.
 */
const SessionsSchema = z.array(
  z.object({
    DeviceId: z.string().nullish(),
    NowPlayingItem: z.object({ Id: z.string().nullish() }).nullish(),
    PlayState: z.object({ PlaySessionId: z.string().nullish(), MediaSourceId: z.string().nullish() }).nullish(),
    TranscodingInfo: TranscodingSchema.nullish(),
  }),
);

/** The encoder of this device's playback of a title; null when none runs. */
export async function encoderOf(
  s: Services,
  c: Context<AppEnv>,
  itemId: string,
  playSessionId: string,
): Promise<Transcoding | null> {
  const { deviceId } = c.get("session");
  const raw = await asUser(s, c).get("/Sessions", { deviceId, userId: undefined }, 5_000);
  // Only this player's device (the filter above, checked again in case Jellyfin ignores it), then the play session
  // where Jellyfin names one, else the item this device is playing. Until the first picture nothing was reported as
  // playing, and the encoder runs already.
  const ours = SessionsSchema.parse(raw).filter((x) => !x.DeviceId || x.DeviceId === deviceId);
  const mine =
    ours.find((x) => x.PlayState?.PlaySessionId === playSessionId) ??
    ours.find((x) => plainId(x.NowPlayingItem?.Id ?? "") === itemId) ??
    ours.find((x) => !x.NowPlayingItem && x.TranscodingInfo);
  return mine?.TranscodingInfo ?? null;
}
