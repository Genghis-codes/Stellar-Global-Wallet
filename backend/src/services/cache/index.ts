/**
 * Unified cache module (#257). Two tiers, one entry-level TTL semantic:
 *
 * - `MemoryCache`: per-process, synchronous, for cheap short-lived values.
 * - `createRedisCache(namespace)`: shared across instances, JSON values, fail-open.
 *
 * Not yet covered by the design in docs/design/257-unified-cache.md:
 * single-flight, stale-while-revalidate, metrics, and migrating sorobanCache.ts.
 */
export { MemoryCache } from "./memoryCache";
export { createRedisCache } from "./redisCache";
export type { RedisCache } from "./redisCache";
