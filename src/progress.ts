// What a run is doing right now, for the panel to say in a sentence. Shown and forgotten: it is no part of the result.

export type Progress =
  /** images on their way: how many of those this run needs are there, and the bytes that came so far */
  | { stage: "images"; ready: number; total: number; bytes: number }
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
  private told = 0;
  constructor(tell: Tell) {
    this.tell = tell;
  }

  /** This image is not here yet. */
  start(ref: string): void {
    if (!this.images.has(ref)) this.images.set(ref, false);
    this.say();
  }

  layer(id: string, bytes: number): void {
    if (bytes <= (this.layers.get(id) ?? 0)) return;
    this.layers.set(id, bytes);
    if (Date.now() - this.told >= EVERY_MS) this.say();
  }

  ready(ref: string): void {
    this.images.set(ref, true);
    this.say();
  }

  private say(): void {
    this.told = Date.now();
    const all = [...this.images.values()];
    const bytes = [...this.layers.values()].reduce((a, b) => a + b, 0);
    this.tell({ stage: "images", ready: all.filter(Boolean).length, total: all.length, bytes });
  }
}
