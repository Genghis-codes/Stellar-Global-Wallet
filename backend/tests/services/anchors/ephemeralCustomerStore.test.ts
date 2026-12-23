import { EphemeralCustomerStore } from "../../../src/services/anchors/ephemeralCustomerStore";

type StoredEntry = {
  iv: Buffer;
  ciphertext: Buffer;
  authTag: Buffer;
  expiresAt: number;
};

function rawEntries(store: EphemeralCustomerStore): Map<string, StoredEntry> {
  return (store as unknown as { entries: Map<string, StoredEntry> }).entries;
}

describe("EphemeralCustomerStore (#479)", () => {
  const pii = {
    type: "sep24",
    first_name: "Alice",
    last_name: "Example",
    email_address: "alice@example.com",
    bank_account_number: "123-45-6789",
  };

  it("encrypts staged PII at rest and round-trips it before deletion", () => {
    const store = new EphemeralCustomerStore({ ttlMs: 60_000 });
    const token = store.stage(pii);

    expect(store.size()).toBe(1);
    const entry = rawEntries(store).get(token);
    expect(entry).toBeDefined();
    expect(entry!.ciphertext.toString("utf8")).not.toContain("alice@example.com");
    expect(entry!.ciphertext.toString("utf8")).not.toContain("123-45-6789");
    expect(entry!.ciphertext.toString("utf8")).not.toContain("Alice");

    expect(store.retrieve(token)).toEqual(pii);
  });

  it("wipes ciphertext, IV and auth tag buffers when deleted", () => {
    const store = new EphemeralCustomerStore();
    const token = store.stage(pii);
    const entry = rawEntries(store).get(token)!;
    expect(entry.ciphertext.some((byte) => byte !== 0)).toBe(true);

    expect(store.delete(token)).toBe(true);
    expect(store.size()).toBe(0);
    expect(store.retrieve(token)).toBeUndefined();
    expect(store.delete(token)).toBe(false);
    expect(entry.ciphertext.every((byte) => byte === 0)).toBe(true);
    expect(entry.iv.every((byte) => byte === 0)).toBe(true);
    expect(entry.authTag.every((byte) => byte === 0)).toBe(true);
  });

  it("purges entries at the TTL boundary and wipes their buffers", () => {
    let now = 1_000;
    const store = new EphemeralCustomerStore({ ttlMs: 5_000, now: () => now });
    const token = store.stage(pii);
    const entry = rawEntries(store).get(token)!;

    now = 5_999;
    expect(store.retrieve(token)).toEqual(pii);

    now = 6_000;
    expect(store.retrieve(token)).toBeUndefined();
    expect(store.size()).toBe(0);
    expect(rawEntries(store).has(token)).toBe(false);
    expect(entry.ciphertext.every((byte) => byte === 0)).toBe(true);
  });

  it("purges expired entries lazily on the next stage", () => {
    let now = 0;
    const store = new EphemeralCustomerStore({ ttlMs: 1_000, now: () => now });
    store.stage(pii);
    expect(store.size()).toBe(1);

    now = 2_000;
    store.stage({ type: "sep24" });
    expect(store.size()).toBe(1);
  });

  it("rejects payloads over the size cap without leaving an entry", () => {
    const store = new EphemeralCustomerStore({ maxBytes: 64 });
    expect(() => store.stage({ ...pii, note: "x".repeat(200) })).toThrow(RangeError);
    expect(store.size()).toBe(0);
  });

  it("discards tampered ciphertext instead of returning corrupted PII", () => {
    const store = new EphemeralCustomerStore();
    const token = store.stage(pii);
    const entry = rawEntries(store).get(token)!;
    entry.ciphertext[0] ^= 0xff;

    expect(store.retrieve(token)).toBeUndefined();
    expect(store.size()).toBe(0);
    expect(entry.ciphertext.every((byte) => byte === 0)).toBe(true);
  });

  it("validates configuration and zeroes the key on destroy", () => {
    expect(() => new EphemeralCustomerStore({ ttlMs: 0 })).toThrow(RangeError);
    expect(() => new EphemeralCustomerStore({ maxBytes: -1 })).toThrow(RangeError);
    expect(() => new EphemeralCustomerStore({ key: Buffer.alloc(16) })).toThrow(RangeError);

    const key = Buffer.alloc(32, 7);
    const store = new EphemeralCustomerStore({ key });
    const token = store.stage(pii);
    store.destroy();
    expect(store.size()).toBe(0);
    expect(store.retrieve(token)).toBeUndefined();
    const storedKey = (store as unknown as { key: Buffer }).key;
    expect(storedKey.every((byte) => byte === 0)).toBe(true);
  });
});
