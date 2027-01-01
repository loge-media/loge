// What a run is doing right now, for the panel to say in a sentence. Shown and forgotten: it is no part of the result.

export type Progress =
  /**
   * images on their way: how many of those this run needs are there, and the bytes that came so far. `loading`: a download
   * has begun and is not through. Without it Docker only unpacks, or has not started on the rest.
   */
  | { stage: "images"; ready: number; total: number; bytes: number; loading: boolean }
  /** containers are made and started; then the services have to answer; then they are connected to each other */
  | { stage: "containers" | "health" | "setup" };

export type Tell = (p: Progress) => void;

/** Docker reports several times a second for each layer. */
const EVERY_MS = 500;

/** Adds up the pulls that go at the same time. */
export class PullProgress {
  private readonly tell: Tell;
  private readonly images = new Map<string, boolean>();
  /** by layer: images share some, and a second try starts a layer again */
  private readonly layers = new Map<string, number>();
  /** what Docker said last: less than before when it starts a layer again, and data comes in all the same */
  private readonly last = new Map<string, number>();
  /** layers that have begun to come and are not all here */
  private readonly open = new Set<string>();
  private told = 0;
  constructor(tell: Tell) {
    this.tell = tell;
  }

  /** This image is not here yet. */
  start(ref: string): void {
    if (!this.images.has(ref)) this.images.set(ref, false);
    this.say();
  }

  layer(id: string, bytes: number, whole = false): void {
    const loading = this.open.size > 0;
    if (whole) this.open.delete(id);
    else this.open.add(id);
    const moved = bytes !== this.last.get(id);
    this.last.set(id, bytes);
    this.layers.set(id, Math.max(bytes, this.layers.get(id) ?? 0));
    // that the last one is through is never left out: silence means something else from then on
    if (loading !== this.open.size > 0 || (moved && Date.now() - this.told >= EVERY_MS)) this.say();
  }

  ready(ref: string): void {
    this.images.set(ref, true);
    this.say();
  }

  private say(): void {
    this.told = Date.now();
    const all = [...this.images.values()];
    const bytes = [...this.layers.values()].reduce((a, b) => a + b, 0);
    this.tell({
      stage: "images",
      ready: all.filter(Boolean).length,
      total: all.length,
      bytes,
      loading: this.open.size > 0,
    });
  }
}
