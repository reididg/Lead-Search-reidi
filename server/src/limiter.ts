/** Ограничитель неудачных попыток: max за окно windowMs, затем блок до конца окна. */
export class FailLimiter {
  private fails = new Map<string, { n: number; first: number }>();
  constructor(private max = 5, private windowMs = 15 * 60_000, private now: () => number = Date.now) {}

  blockedFor(key: string): number {
    const e = this.fails.get(key);
    if (!e) return 0;
    if (this.now() - e.first > this.windowMs) { this.fails.delete(key); return 0; }
    return e.n >= this.max ? this.windowMs - (this.now() - e.first) : 0;
  }
  fail(key: string): void {
    const e = this.fails.get(key);
    if (!e || this.now() - e.first > this.windowMs) this.fails.set(key, { n: 1, first: this.now() });
    else e.n++;
  }
  reset(key: string): void { this.fails.delete(key); }
}
