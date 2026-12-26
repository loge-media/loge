// The order in which hls.js asks for the first piece of a film and for its header (docs/player.md §2.7e).
import type Hls from "hls.js";
import type { FragmentLoaderContext, HlsConfig, Loader, LoaderCallbacks, LoaderConfiguration } from "hls.js";

type FragmentLoader = new (config: HlsConfig) => Loader<FragmentLoaderContext>;

/**
 * hls.js asks for the stream's header and for the piece to start with at once, the header first. Jellyfin has no header
 * until it converts, and starts doing so at the film's beginning for it; the piece then makes it stop and start again at
 * the right place. So the header waits for the piece: whatever makes the piece makes the header, too.
 *
 * One class per player: its loaders know of each other.
 */
export function pieceFirst(HlsCtor: typeof Hls): FragmentLoader {
  const Base = HlsCtor.DefaultConfig.loader as unknown as FragmentLoader;
  /** The piece on its way: whether it came, or failed or was given up. */
  let piece: Promise<boolean> | null = null;
  /** Lets go of the header that waits for it. */
  let dropHeader: (() => void) | null = null;

  return class extends Base {
    private settled: ((came: boolean) => void) | null = null;
    /** A header that waits for its piece: what to say when it is no longer wanted. */
    private waiting: (() => void) | null = null;

    override load(
      context: FragmentLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<FragmentLoaderContext>,
    ): void {
      if (context.frag.sn !== "initSegment") {
        const mine = new Promise<boolean>((done) => {
          this.settled = done;
        });
        piece = mine;
        void mine.then(() => {
          if (piece === mine) piece = null;
        });
        const { onSuccess, onError, onTimeout, onAbort } = callbacks;
        super.load(context, config, {
          ...callbacks,
          onSuccess: (...a) => {
            this.settle(true);
            onSuccess(...a);
          },
          onError: (...a) => {
            this.settle(false);
            onError(...a);
          },
          onTimeout: (...a) => {
            this.settle(false);
            onTimeout(...a);
          },
          onAbort: (...a) => {
            this.settle(false);
            onAbort?.(...a);
          },
        });
        return;
      }
      const waiting = () => {
        this.stats.aborted = true;
        callbacks.onAbort?.(this.stats, context, null);
      };
      this.waiting = waiting;
      dropHeader = () => {
        if (this.waiting === waiting) this.waiting = null;
      };
      // The piece is asked for right after the header, in the same breath.
      void Promise.resolve()
        .then(() => piece ?? true)
        .then((came) => {
          if (this.waiting !== waiting) return;
          this.waiting = null;
          if (came) super.load(context, config, callbacks);
        });
    }

    override abort(): void {
      const { waiting } = this;
      this.waiting = null;
      waiting?.();
      super.abort();
      this.settle(false);
    }

    override destroy(): void {
      this.waiting = null;
      super.destroy();
      this.settle(false);
    }

    private settle(came: boolean): void {
      if (!this.settled) return;
      // A header goes down with its piece, without a word: hls.js asks for both again, and hearing of the old header
      // then, it would drop the new piece, over and over.
      if (!came) dropHeader?.();
      this.settled(came);
      this.settled = null;
    }
  };
}
