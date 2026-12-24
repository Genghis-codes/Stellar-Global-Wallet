/**
 * Redis cache tier (#257): JSON values with a per-entry TTL, shared across
 * API instances. Used for upstream lookups that are expensive and change
 * rarely (e.g. stellar.toml metadata, #52).
 *
 * Same failure policy as sorobanCache.ts: Redis being down must never break
 * a request, so every operation logs and degrades to a cache miss / no-op.
 *
 * Keys: `orbit-wal:{network}:{namespace}:{key}`. The layout is unchanged from
 * the former jsonCache.ts, so existing entries stay readable on deploy.
 */
import { createClient, RedisClientType } from "redis";
import { config } from "../../config";

type CacheClient = ReturnType<typeof createClient>;

let _client: CacheClient | undefined;

async function getConnectedClient(): Promise<CacheClient> {
  if (!_client) {
    _client = createClient({ url: config.REDIS_URL });
    (_client as unknown as RedisClientType).on("error", (err: Error) => {
      console.error("[cache] redis error", err.message);
    });
  }
  if (!(_client as unknown as RedisClientType).isOpen) {
    await _client.connect();
  }
  return _client;
}

export interface RedisCache {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
}

export function createRedisCache(namespace: string): RedisCache {
  const keyPrefix = `orbit-wal:${config.STELLAR_NETWORK}:${namespace}:`;
  return {
    async get<T>(key: string): Promise<T | null> {
      try {
        const client = await getConnectedClient();
        const raw = await client.get(keyPrefix + key);
        return raw === null ? null : (JSON.parse(raw) as T);
      } catch (err) {
        console.error(`[cache] ${namespace} get error`, (err as Error).message);
        return null;
      }
    },

    async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
      try {
        const client = await getConnectedClient();
        await client.set(keyPrefix + key, JSON.stringify(value), { EX: ttlSeconds });
      } catch (err) {
        console.error(`[cache] ${namespace} set error`, (err as Error).message);
      }
    },
  };
}
