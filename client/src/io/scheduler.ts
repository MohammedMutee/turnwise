/** Time + timers behind an interface, so the whole app can run on virtual time in tests. */
export interface Scheduler {
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

export const realScheduler: Scheduler = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => window.setTimeout(fn, Math.max(0, ms)) as unknown as number,
  clearTimeout: (id) => window.clearTimeout(id),
};

/** Deterministic virtual clock. `await advance(ms)` runs due timers in order, flushing promises between them. */
export class VirtualScheduler implements Scheduler {
  private t = 0;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void; seq: number }>();
  private seq = 0;

  now() {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number) {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn, seq: this.seq++ });
    return id;
  }

  clearTimeout(id: number) {
    this.timers.delete(id);
  }

  async advance(ms: number) {
    const target = this.t + ms;
    await flush();
    for (;;) {
      let next: [number, { at: number; fn: () => void; seq: number }] | undefined;
      for (const e of this.timers) {
        if (e[1].at <= target && (!next || e[1].at < next[1].at || (e[1].at === next[1].at && e[1].seq < next[1].seq))) next = e;
      }
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = next[1].at;
      next[1].fn();
      await flush();
    }
    this.t = target;
    await flush();
  }

  /** Advance until no timers remain (or the limit is hit). */
  async runAll(limitMs = 120_000) {
    const end = this.t + limitMs;
    while (this.timers.size && this.t < end) await this.advance(50);
  }
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
