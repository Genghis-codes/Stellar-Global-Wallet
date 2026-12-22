/**
 * In-process cache tier (#257): explicit TTL per entry, a size cap (the
 * oldest insertion is evicted first), and explicit invalidation. Per-instance
 * only, so use it where every value is cheap to recompute and short-lived.
 * Synchronous, so it is safe on hot paths.
 *
 * Keys are built by the caller from the complete input the value depends on.
 * Never cache per-user secrets here.
 */
export class MemoryCache<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly defaultTtlMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 5000
  ) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T, ttlMs = this.defaultTtlMs): void {
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      // Evict the oldest insertion; Map iterates in insertion order.
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}
