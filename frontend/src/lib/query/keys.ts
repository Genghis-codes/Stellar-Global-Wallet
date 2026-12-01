import type { PageQuery } from "@/lib/api/types";

/**
 * Query-key factory. Every React Query key in the app comes from here so
 * invalidation stays predictable:
 *
 *   [domain, scope?, ...params]
 *
 * - `domain` matches the API module (account, config, price, preferences).
 * - Account-scoped keys put the account id second, so
 *   `queryClient.invalidateQueries({ queryKey: queryKeys.account.all(id) })`
 *   refreshes everything for that account after a transaction.
 * - Add new domains here alongside their API module.
 */
export const queryKeys = {
  account: {
    all: (accountId: string) => ["account", accountId] as const,
    detail: (accountId: string) => ["account", accountId, "detail"] as const,
    balances: (accountId: string) => ["account", accountId, "balances"] as const,
    reserves: (accountId: string) => ["account", accountId, "reserves"] as const,
    signers: (accountId: string) => ["account", accountId, "signers"] as const,
    transactions: (accountId: string, page: PageQuery = {}) => ["account", accountId, "transactions", page] as const,
    payments: (accountId: string, page: PageQuery = {}) => ["account", accountId, "payments", page] as const,
    activity: (accountId: string, page: PageQuery = {}) => ["account", accountId, "activity", page] as const,
    /** Infinite lists (all pages under one key). */
    feed: (accountId: string, source: "payments" | "transactions" | "activity") =>
      ["account", accountId, "feed", source] as const,
    claimable: (accountId: string) => ["account", accountId, "claimable"] as const,
    submissions: (accountId: string) => ["account", accountId, "submissions"] as const,
  },
  config: {
    all: () => ["config"] as const,
    app: () => ["config", "app"] as const,
    networkInfo: () => ["config", "network-info"] as const,
    fees: () => ["config", "fees"] as const,
    flags: () => ["config", "flags"] as const,
    health: () => ["config", "health"] as const,
  },
  price: {
    all: () => ["price"] as const,
    many: (assets: string[]) => ["price", "many", [...assets].sort()] as const,
    history: (asset: string, range: string) => ["price", "history", asset, range] as const,
  },
  transactions: {
    all: () => ["transactions"] as const,
    detail: (hash: string, account?: string) => ["transactions", "detail", hash.toLowerCase(), account ?? null] as const,
    status: (hash: string) => ["transactions", "status", hash.toLowerCase()] as const,
    signatures: (hash: string) => ["transactions", "signatures", hash.toLowerCase()] as const,
  },
  assets: {
    all: () => ["assets"] as const,
    verified: () => ["assets", "verified"] as const,
    search: (query: string) => ["assets", "search", query] as const,
    metadata: (code: string, issuer: string) => ["assets", "metadata", code, issuer] as const,
  },
  preferences: {
    all: (accountId: string) => ["preferences", accountId] as const,
  },
  email: {
    all: (accountId: string) => ["email", accountId] as const,
  },
  devices: {
    all: (accountId: string) => ["devices", accountId] as const,
  },
  contract: {
    all: () => ["contract"] as const,
    status: () => ["contract", "status"] as const,
    admin: () => ["contract", "admin"] as const,
    upgrade: () => ["contract", "upgrade"] as const,
    recovery: () => ["contract", "recovery"] as const,
    guardianChange: () => ["contract", "guardianChange"] as const,
    assets: (accountId: string) => ["contract", "assets", accountId] as const,
    allowances: (accountId: string) => ["contract", "allowances", accountId] as const,
    pendingLimit: (accountId: string, assetCode: string) => ["contract", "pendingLimit", accountId, assetCode] as const,
  },
  pendingTxs: {
    all: (accountId: string) => ["pendingTxs", accountId] as const,
    list: (accountId: string) => ["pendingTxs", accountId, "list"] as const,
    detail: (accountId: string, id: string) => ["pendingTxs", accountId, "detail", id] as const,
  },
  swap: {
    all: (accountId: string) => ["swap", accountId] as const,
    quote: (accountId: string, mode: string, from: string, to: string, amount: string) =>
      ["swap", accountId, "quote", mode, from, to, amount] as const,
  },
  resolve: {
    address: (address: string) => ["resolve", address] as const,
  },
  wallet: {
    paymentRequest: (uri: string) => ["wallet", "payment-request", uri] as const,
    paths: (accountId: string, mode: string, sendAsset: string, destAsset: string, amount: string) =>
      ["wallet", "paths", accountId, mode, sendAsset, destAsset, amount] as const,
  },
} as const;
