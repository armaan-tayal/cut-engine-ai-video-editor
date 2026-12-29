export type Range = { startMs: number; endMs: number };
export type Plan = { baseRevision: number; remove: Range[] };
type Track = readonly Range[];
export class Timeline {
  private history: Track[];
  private cursor = 0;
  private version = 0;
  constructor(durationMs: number) {
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0)
      throw Error("Invalid duration");
    this.history = [[{ startMs: 0, endMs: durationMs }]];
  }
  get revision() {
    return this.version;
  }
  get clips() {
    return this.history[this.cursor].map((c) => ({ ...c }));
  }
  get duration() {
    return this.clips.reduce((n, c) => n + c.endMs - c.startMs, 0);
  }
  apply(plan: Plan) {
    if (plan?.baseRevision !== this.version) throw Error("Stale plan");
    if (!Array.isArray(plan.remove) || !plan.remove.length)
      throw Error("Expected cuts");
    const length = this.duration;
    let prev = 0;
    for (const cut of plan.remove) {
      const { startMs: a, endMs: b } = cut;
      if (
        !Number.isSafeInteger(a) ||
        !Number.isSafeInteger(b) ||
        a < prev ||
        b <= a ||
        b > length
      )
        throw Error("Invalid or overlapping cuts");
      prev = b;
    }
    // All coordinates refer to the same pre-edit sequence.
    const next: Range[] = [];
    let t = 0,
      i = 0;
    for (const clip of this.clips) {
      const end = t + clip.endMs - clip.startMs;
      let pos = t;
      const keep = (until: number) => {
        if (pos < until)
          next.push({
            startMs: clip.startMs + (pos - t),
            endMs: clip.startMs + (until - t),
          });
      };
      while (i < plan.remove.length && plan.remove[i].startMs < end) {
        const cut = plan.remove[i];
        keep(cut.startMs);
        pos = cut.endMs;
        if (pos > end) break;
        i++;
      }
      keep(end);
      t = end;
    }
    if (!next.length) throw Error("Cannot remove entire timeline");
    this.history.splice(this.cursor + 1, Infinity, next);
    this.cursor++;
    this.version++;
  }
  undo() {
    if (this.cursor > 0) {
      this.cursor--;
      this.version++;
    }
  }
  redo() {
    if (this.cursor + 1 < this.history.length) {
      this.cursor++;
      this.version++;
    }
  }
}
