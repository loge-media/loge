// How it goes with being found, as `loge announce` writes it down in its container and the panel reads it.
import { z } from "zod";

/** In the container's memory; its file system is read-only. */
export const STATE_FILE = "/tmp/announce.json";

export const AnnounceStateSchema = z.object({
  /**
   * on: announced on `addresses`. taken: another program keeps the mDNS port for itself. no-network: this computer has no
   * address of a home network.
   */
  state: z.enum(["on", "taken", "no-network", "failed"]),
  addresses: z.array(z.string()),
  error: z.string().optional(),
});
export type AnnounceState = z.infer<typeof AnnounceStateSchema>;
