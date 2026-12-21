import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api/errors";
import { makeQueryClient, shouldRetry } from "./client";
import { getInvalidationKeys, invalidateMutationQueries, mutationInvalidations, queryKeys, type MutationName } from "./keys";

const err = (status: number, code: string) => new ApiError(code, { status, code });
const GA = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const GB = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const HASH = "A".repeat(64);

describe("shouldRetry", () => {
  it("retries transient failures up to the limit", () => {
    expect(shouldRetry(0, new ApiError("offline", { status: 0, code: "NETWORK_ERROR", retryable: true }))).toBe(true);
    expect(shouldRetry(1, err(503, "SERVICE_UNAVAILABLE"))).toBe(true);
    expect(shouldRetry(2, err(503, "SERVICE_UNAVAILABLE"))).toBe(false);
  });

  it("does not retry client errors, cancellations or unknown errors", () => {
    expect(shouldRetry(0, err(404, "ACCOUNT_NOT_FOUND"))).toBe(false);
    expect(shouldRetry(0, err(401, "SESSION_EXPIRED"))).toBe(false);
    expect(shouldRetry(0, new ApiError("x", { status: 0, code: "ABORTED", retryable: true }))).toBe(false);
    expect(shouldRetry(0, new Error("boom"))).toBe(false);
  });
});

describe("queryKeys", () => {
  it("covers every API endpoint domain with consistent prefixes", () => {
    const accountAll = queryKeys.account.all(GA);
    expect(queryKeys.account.detail(GA).slice(0, accountAll.length)).toEqual([...accountAll]);
    expect(queryKeys.account.balances(GA).slice(0, accountAll.length)).toEqual([...accountAll]);
    expect(queryKeys.account.reserves(GA).slice(0, accountAll.length)).toEqual([...accountAll]);
    expect(queryKeys.account.signers(GA).slice(0, accountAll.length)).toEqual([...accountAll]);
    expect(queryKeys.account.payments(GA, { limit: 10 })).toEqual(["account", GA, "payments", { limit: 10 }]);
    expect(queryKeys.account.exportCsv(GA, { from: "2026-01-01" })).toEqual([
      "account",
      GA,
      "transactions",
      "export",
      { from: "2026-01-01" },
    ]);
    expect(queryKeys.account.claimable(GA)).toEqual(["account", GA, "claimable"]);
    expect(queryKeys.account.claimable(GA, { limit: 5 })).toEqual(["account", GA, "claimable", { limit: 5 }]);

    expect(queryKeys.auth.challenge(GA).slice(0, 1)).toEqual([...queryKeys.auth.all()]);
    expect(queryKeys.auth.csrf().slice(0, 1)).toEqual([...queryKeys.auth.all()]);

    expect(queryKeys.config.healthDetails().slice(0, 1)).toEqual([...queryKeys.config.all()]);
    expect(queryKeys.price.one("XLM").slice(0, 1)).toEqual([...queryKeys.price.all()]);
    expect(queryKeys.multisig.thresholds(GA).slice(0, 2)).toEqual([...queryKeys.multisig.all(GA)]);
    expect(queryKeys.resolve.address("bob*example.com").slice(0, 1)).toEqual([...queryKeys.resolve.all()]);
    expect(queryKeys.wallet.paymentRequest("web+stellar:pay?destination=G").slice(0, 1)).toEqual([...queryKeys.wallet.all()]);
  });

  it("nests contract and transaction keys cleanly", () => {
    expect(queryKeys.contract.guardians().slice(0, 1)).toEqual([...queryKeys.contract.all()]);
    expect(queryKeys.contract.allowance(GA, "USDC").slice(0, 3)).toEqual([...queryKeys.contract.allowances(GA)]);
    expect(queryKeys.contract.pendingLimit(GA, "USDC")).toEqual(["contract", "pendingLimit", GA, "USDC"]);
    expect(queryKeys.contract.pendingLimit(GA, "USDC", GB)).toEqual(["contract", "pendingLimit", GA, "USDC", GB]);

    expect(queryKeys.transactions.detail(HASH, GA)).toEqual(["transactions", "detail", HASH.toLowerCase(), GA]);
    expect(queryKeys.transactions.status(HASH)).toEqual(["transactions", "status", HASH.toLowerCase()]);
    expect(queryKeys.transactions.signatures(HASH)).toEqual(["transactions", "signatures", HASH.toLowerCase()]);
    expect(queryKeys.transactions.accountStatuses(GA)).toEqual(["transactions", "account", GA, "statuses"]);
    expect(queryKeys.transactions.accountStatuses(GA, 20)).toEqual(["transactions", "account", GA, "statuses", 20]);
  });

  it("normalises and deduplicates price.many key order", () => {
    expect(queryKeys.price.many(["XLM", "AQUA", "XLM"])).toEqual(queryKeys.price.many(["AQUA", "XLM"]));
  });

  it("builds a client with app defaults", () => {
    const client = makeQueryClient();
    expect(client.getDefaultOptions().queries?.staleTime).toBe(30_000);
  });
});

describe("mutationInvalidations", () => {
  const seedCache = () => {
    const client = makeQueryClient();
    const keys = [
      queryKeys.account.balances(GA),
      queryKeys.account.balances(GB),
      queryKeys.pendingTxs.list(GA),
      queryKeys.pendingTxs.detail(GA, "ptx-1"),
      queryKeys.multisig.thresholds(GA),
      queryKeys.contract.status(),
      queryKeys.contract.admin(),
      queryKeys.contract.guardians(),
      queryKeys.contract.guardianChange(),
      queryKeys.contract.recovery(),
      queryKeys.contract.upgrade(),
      queryKeys.contract.assets(GA),
      queryKeys.contract.allowances(GA),
      queryKeys.contract.allowance(GA, "USDC"),
      queryKeys.contract.pendingLimit(GA, "USDC"),
      queryKeys.devices.all(GA),
      queryKeys.email.all(GA),
      queryKeys.preferences.all(GA),
      queryKeys.transactions.detail(HASH, GA),
      queryKeys.transactions.status(HASH),
      queryKeys.transactions.signatures(HASH),
      queryKeys.transactions.accountStatuses(GA),
      queryKeys.swap.quote(GA, "strict-send", "XLM", "USDC", "10"),
      queryKeys.config.flags(),
      queryKeys.config.app(),
    ];
    for (const key of keys) client.setQueryData(key, { ok: true });
    return client;
  };

  it("invalidates related keys on wallet.submit without touching other accounts or flags", async () => {
    const client = seedCache();
    await invalidateMutationQueries(client, "wallet.submit", { accountId: GA, txHash: HASH });

    expect(client.getQueryState(queryKeys.account.balances(GA))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.pendingTxs.list(GA))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.multisig.thresholds(GA))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.transactions.detail(HASH, GA))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.transactions.status(HASH))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.transactions.signatures(HASH))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.transactions.accountStatuses(GA))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.swap.quote(GA, "strict-send", "XLM", "USDC", "10"))?.isInvalidated).toBe(true);

    // Unrelated keys remain fresh.
    expect(client.getQueryState(queryKeys.account.balances(GB))?.isInvalidated).toBe(false);
    expect(client.getQueryState(queryKeys.config.flags())?.isInvalidated).toBe(false);
    expect(client.getQueryState(queryKeys.preferences.all(GA))?.isInvalidated).toBe(false);
  });

  it("invalidates contract account, allowance, and governance state on contract.submit", async () => {
    const client = seedCache();
    await invalidateMutationQueries(client, "contract.submit", { accountId: GA, assetCode: "USDC" });

    expect(client.getQueryState(queryKeys.contract.status())?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.contract.admin())?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.contract.guardians())?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.contract.guardianChange())?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.contract.recovery())?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.contract.upgrade())?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.contract.assets(GA))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.contract.allowances(GA))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.contract.allowance(GA, "USDC"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.contract.pendingLimit(GA, "USDC"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.config.app())?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.account.balances(GB))?.isInvalidated).toBe(false);
  });

  it("invalidates targeted domains for settings and pending-tx mutations", async () => {
    const cases: Array<{ mutation: MutationName; key: readonly unknown[] }> = [
      { mutation: "devices.register", key: queryKeys.devices.all(GA) },
      { mutation: "devices.remove", key: queryKeys.devices.all(GA) },
      { mutation: "email.submit", key: queryKeys.email.all(GA) },
      { mutation: "email.verify", key: queryKeys.email.all(GA) },
      { mutation: "preferences.update", key: queryKeys.preferences.all(GA) },
      { mutation: "dev.fund", key: queryKeys.account.balances(GA) },
      { mutation: "pendingTxs.create", key: queryKeys.pendingTxs.list(GA) },
      { mutation: "pendingTxs.addSignatures", key: queryKeys.pendingTxs.detail(GA, "ptx-1") },
      { mutation: "pendingTxs.cancel", key: queryKeys.pendingTxs.detail(GA, "ptx-1") },
      { mutation: "pendingTxs.submit", key: queryKeys.account.balances(GA) },
      { mutation: "multisig.submit", key: queryKeys.multisig.thresholds(GA) },
    ];
    for (const { mutation, key } of cases) {
      const client = seedCache();
      await invalidateMutationQueries(client, mutation, { accountId: GA, pendingTxId: "ptx-1" });
      expect(client.getQueryState(key)?.isInvalidated, mutation).toBe(true);
    }
  });

  it("deduplicates invalidation keys and leaves read-only POST builders empty", () => {
    const keys = getInvalidationKeys("contract.submit", { accountId: GA, assetCode: "USDC" });
    const serialized = keys.map((k) => JSON.stringify(k));
    expect(new Set(serialized).size).toBe(serialized.length);

    expect(mutationInvalidations["wallet.buildSend"]()).toEqual([]);
    expect(mutationInvalidations["wallet.precheck"]()).toEqual([]);
    expect(mutationInvalidations["account.closeDryRun"]()).toEqual([]);
    expect(mutationInvalidations["multisig.buildSetOptions"]()).toEqual([]);
    expect(mutationInvalidations["contract.buildSetSpendLimit"]()).toEqual([]);
  });

  it("returns empty list when account-scoped context is omitted", () => {
    expect(getInvalidationKeys("devices.register", {})).toEqual([]);
    expect(getInvalidationKeys("email.verify", {})).toEqual([]);
    expect(getInvalidationKeys("preferences.update", {})).toEqual([]);
    expect(getInvalidationKeys("pendingTxs.create", {})).toEqual([]);
  });
});
