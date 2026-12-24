import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

/**
 * Short-lived encrypted in-memory staging for SEP-12 customer payloads (#479).
 *
 * KYC data must never be written to Postgres, Redis, logs or disk. This store
 * only bridges input validation and the outbound anchor call:
 *
 *   - each entry is encrypted with AES-256-GCM under a per-store random key;
 *   - the plaintext buffer is zeroed immediately after encryption;
 *   - `delete()` overwrites the ciphertext, IV and auth tag buffers with zeros
 *     before dropping the entry;
 *   - entries expire after `ttlMs` and are purged lazily on every operation,
 *     so an abandoned request cannot leave PII around indefinitely;
 *   - `destroy()` clears all entries and zeroes the store key.
 *
 * JavaScript strings cannot be zeroed reliably, so callers still keep the
 * plaintext object lifetime as short as possible and never persist it.
 */

export interface EphemeralCustomerStoreOptions {
  ttlMs?: number;
  maxBytes?: number;
  key?: Buffer;
  now?: () => number;
}

interface EncryptedEntry {
  iv: Buffer;
  ciphertext: Buffer;
  authTag: Buffer;
  expiresAt: number;
}

const KEY_BYTES = 32;
const IV_BYTES = 12;
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_MAX_BYTES = 64 * 1024;

export class EphemeralCustomerStore {
  private readonly entries = new Map<string, EncryptedEntry>();
  private readonly key: Buffer;
  private readonly ttlMs: number;
  private readonly maxBytes: number;
  private readonly now: () => number;

  constructor(options: EphemeralCustomerStoreOptions = {}) {
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError("Ephemeral customer TTL must be a positive number of milliseconds");
    }
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new RangeError("Ephemeral customer payload limit must be positive");
    }
    if (options.key !== undefined && options.key.length !== KEY_BYTES) {
      throw new RangeError(`Ephemeral customer store key must be ${KEY_BYTES} bytes`);
    }

    this.ttlMs = ttlMs;
    this.maxBytes = maxBytes;
    this.now = options.now ?? (() => Date.now());
    this.key = options.key ? Buffer.from(options.key) : randomBytes(KEY_BYTES);
  }

  /** Encrypt and stage a payload, returning the opaque handle used to delete it. */
  stage(payload: Record<string, unknown>): string {
    this.purgeExpired();

    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    try {
      if (plaintext.length > this.maxBytes) {
        throw new RangeError("Customer payload exceeds the ephemeral store size limit");
      }

      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", this.key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const authTag = cipher.getAuthTag();
      const token = randomBytes(24).toString("base64url");

      this.entries.set(token, {
        iv,
        ciphertext,
        authTag,
        expiresAt: this.now() + this.ttlMs,
      });
      return token;
    } finally {
      plaintext.fill(0);
    }
  }

  /** Decrypt a staged payload; returns `undefined` if missing, expired or tampered. */
  retrieve(token: string): Record<string, unknown> | undefined {
    this.purgeExpired();
    const entry = this.entries.get(token);
    if (!entry) return undefined;

    let plaintext: Buffer | undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, entry.iv);
      decipher.setAuthTag(entry.authTag);
      plaintext = Buffer.concat([decipher.update(entry.ciphertext), decipher.final()]);
      return JSON.parse(plaintext.toString("utf8")) as Record<string, unknown>;
    } catch {
      this.deleteEntry(token, entry);
      return undefined;
    } finally {
      plaintext?.fill(0);
    }
  }

  /** Delete a staged payload and wipe its ciphertext buffers. */
  delete(token: string): boolean {
    const entry = this.entries.get(token);
    if (!entry) return false;
    this.deleteEntry(token, entry);
    return true;
  }

  /** Wipe every expired entry; returns how many were removed. */
  purgeExpired(): number {
    const now = this.now();
    let purged = 0;
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.deleteEntry(token, entry);
        purged += 1;
      }
    }
    return purged;
  }

  size(): number {
    this.purgeExpired();
    return this.entries.size;
  }

  clear(): void {
    for (const [token, entry] of this.entries) {
      this.deleteEntry(token, entry);
    }
  }

  destroy(): void {
    this.clear();
    this.key.fill(0);
  }

  private deleteEntry(token: string, entry: EncryptedEntry): void {
    entry.ciphertext.fill(0);
    entry.iv.fill(0);
    entry.authTag.fill(0);
    this.entries.delete(token);
  }
}
