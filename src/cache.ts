/** Bounded per-process cache. A zero TTL coalesces only simultaneous reads. */
export class TtlCache<T> {
  private readonly store = new Map<string, { expiresAt: number; value: T }>();
  private readonly pending = new Map<string, Promise<T>>();

  constructor(private readonly ttlMs: number, private readonly capacity = 1024) {}

  get(key: string): T | undefined {
    const existing = this.store.get(key);
    if (!existing) return undefined;
    if (Date.now() >= existing.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return existing.value;
  }

  delete(key: string): void { this.store.delete(key); }

  set(key: string, value: T): void {
    if (this.ttlMs <= 0) return;
    this.store.delete(key);
    if (this.store.size >= this.capacity) this.store.delete(this.store.keys().next().value!);
    this.store.set(key, { expiresAt: Date.now() + this.ttlMs, value });
  }

  async getOrLoad(key: string, load: () => Promise<T>): Promise<T> {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    const active = this.pending.get(key);
    if (active) return active;
    const promise = Promise.resolve().then(load).then(value => {
      if (value != null) this.set(key, value);
      return value;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }
}
