/**
 * Live-Postgres checks for the contacts table (migration 001) and the GDPR
 * export / erasure / retention jobs, under the real RLS roles. Runs when
 * TEST_DATABASE_URL reaches a database; TEST_REQUIRE_POSTGRES=1 makes a
 * missing database a failure instead of a skip.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { deleteUserData, ensureAuditTable, exportUserData, rawPool, runRetentionJobs } from "../../src/db";
import { PgContactsStore, type Contact } from "../../src/routes/contacts";

const alice = StellarSdk.Keypair.random().publicKey();
const bob = StellarSdk.Keypair.random().publicKey();

function contact(id: string, updatedAt: string, name = "Ada"): Contact {
  return {
    id,
    name,
    address: StellarSdk.Keypair.random().publicKey(),
    memoType: "none",
    memo: "",
    note: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt,
  };
}

let pgAvailable = false;

beforeAll(async () => {
  try {
    await rawPool.query("SELECT 1");
    await ensureAuditTable(rawPool);
    pgAvailable = true;
  } catch (err) {
    if (process.env.TEST_REQUIRE_POSTGRES === "1") console.error("[contactsPrivacy] Postgres unavailable:", err);
  }
}, 30_000);

afterAll(async () => {
  if (pgAvailable) {
    for (const acct of [alice, bob]) await deleteUserData(acct).catch(() => undefined);
    await rawPool.end().catch(() => undefined);
  }
});

function live(name: string, fn: () => Promise<void>) {
  it(name, async () => {
    if (process.env.TEST_REQUIRE_POSTGRES === "1") expect(pgAvailable).toBe(true);
    if (!pgAvailable) return;
    await fn();
  });
}

describe("contacts store (live Postgres)", () => {
  const store = new PgContactsStore(rawPool);

  live("upserts, lists per account, and keeps the newer row on a stale write", async () => {
    const first = contact("c-1", "2026-02-01T00:00:00.000Z");
    expect(await store.upsert(alice, first)).toEqual(first);
    await store.upsert(bob, contact("c-1", "2026-02-01T00:00:00.000Z", "Bob's"));

    const stale = { ...first, name: "Old", updatedAt: "2026-01-15T00:00:00.000Z" };
    expect((await store.upsert(alice, stale)).name).toBe("Ada");
    const newer = { ...first, name: "Ada L.", updatedAt: "2026-03-01T00:00:00.000Z" };
    expect((await store.upsert(alice, newer)).name).toBe("Ada L.");

    const list = await store.list(alice);
    expect(list.map((c) => c.name)).toEqual(["Ada L."]);
    expect((await store.list(bob)).map((c) => c.name)).toEqual(["Bob's"]);
  });

  live("delete is scoped to the account and idempotent", async () => {
    await store.remove(alice, "c-1");
    await store.remove(alice, "c-1");
    expect(await store.list(alice)).toEqual([]);
    expect(await store.list(bob)).toHaveLength(1);
  });
});

describe("GDPR export / erasure / retention (live Postgres)", () => {
  live("exports only the caller's rows without credentials, then erases them", async () => {
    await rawPool.query(
      "INSERT INTO verified_emails (account, email, verified, token) VALUES ($1, 'a@example.com', true, 'secret-token')",
      [alice]
    );
    await rawPool.query("INSERT INTO devices (account, platform, token) VALUES ($1, 'web', 'push-token')", [alice]);
    await rawPool.query("INSERT INTO user_preferences (account, preferences) VALUES ($1, '{\"currency\":\"EUR\"}')", [alice]);
    await new PgContactsStore(rawPool).upsert(alice, contact("c-2", "2026-02-01T00:00:00.000Z"));

    const exported = await exportUserData(alice);
    expect(exported.verified_emails).toHaveLength(1);
    expect(exported.verified_emails[0]).not.toHaveProperty("token");
    expect(exported.devices).toHaveLength(1);
    expect(exported.user_preferences).toHaveLength(1);
    expect(exported.contacts).toHaveLength(1);
    for (const rows of Object.values(exported)) {
      for (const row of rows as Array<Record<string, unknown>>) {
        expect([row.account, row.source_public_key, row.public_key]).toContain(alice);
      }
    }

    const removed = await deleteUserData(alice);
    expect(removed).toMatchObject({ verified_emails: 1, devices: 1, user_preferences: 1, contacts: 1 });
    const after = await exportUserData(alice);
    expect(Object.values(after).every((rows) => rows.length === 0)).toBe(true);
    // Bob's contact from the previous suite is untouched.
    expect((await exportUserData(bob)).contacts).toHaveLength(1);
  });

  live("retention purges stale devices and sessions as the service role", async () => {
    await rawPool.query(
      "INSERT INTO devices (account, platform, token, last_seen_at) VALUES ($1, 'web', 'old-token', NOW() - interval '400 days')",
      [bob]
    );
    const removed = await runRetentionJobs();
    expect(removed.devices).toBeGreaterThanOrEqual(1);
    expect(removed).toHaveProperty("sessions");
    const { rows } = await rawPool.query("SELECT 1 FROM devices WHERE token = 'old-token'");
    expect(rows).toHaveLength(0);
  });
});
