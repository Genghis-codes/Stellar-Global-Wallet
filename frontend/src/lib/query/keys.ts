import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { PageQuery } from "@/lib/api/types";

/**
 * Query-key factory. Every React Query key in the app comes from here so
 * invalidation stays predictable:
 *
 *   [domain, scope?, ...params]
 *
 * - `domain` matches the API module (account, assets, auth, config, contract,
 *   devices, email, multisig, pendingTxs, preferences, price, resolve,
 *   transactions, wallet, plus swap).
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
    exportCsv: (accountId: string, range: { from?: string; to?: string } = {}) =>
      ["account", accountId, "transactions", "export", range] as const,
    payments: (accountId: string, page: PageQuery = {}) => ["account", accountId, "payments", page] as const,
    activity: (accountId: string, page: PageQuery = {}) => ["account", accountId, "activity", page] as const,
    /** Infinite lists (all pages under one key). */
    feed: (accountId: string, source: "payments" | "transactions" | "activity") =>
      ["account", accountId, "feed", source] as const,
    claimable: (accountId: string, page?: PageQuery) =>
      page ? (["account", accountId, "claimable", page] as const) : (["account", accountId, "claimable"] as const),
    submissions: (accountId: string) => ["account", accountId, "submissions"] as const,
  },
  auth: {
    all: () => ["auth"] as const,
    challenge: (accountId: string) => ["auth", "challenge", accountId] as const,
    csrf: () => ["auth", "csrf"] as const,
  },
  config: {
    all: () => ["config"] as const,
    app: () => ["config", "app"] as const,
    networkInfo: () => ["config", "network-info"] as const,
    fees: () => ["config", "fees"] as const,
    flags: () => ["config", "flags"] as const,
    health: () => ["config", "health"] as const,
    healthDetails: () => ["config", "health", "details"] as const,
  },
  price: {
    all: () => ["price"] as const,
    one: (asset: string) => ["price", "one", asset] as const,
    many: (assets: string[]) => ["price", "many", [...new Set(assets)].sort()] as const,
    history: (asset: string, range: string) => ["price", "history", asset, range] as const,
  },
  transactions: {
    all: () => ["transactions"] as const,
    detail: (hash: string, account?: string) => ["transactions", "detail", hash.toLowerCase(), account ?? null] as const,
    status: (hash: string) => ["transactions", "status", hash.toLowerCase()] as const,
    accountStatuses: (accountId: string, limit?: number) =>
      limit === undefined
        ? (["transactions", "account", accountId, "statuses"] as const)
        : (["transactions", "account", accountId, "statuses", limit] as const),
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
  multisig: {
    all: (accountId: string) => ["multisig", accountId] as const,
    thresholds: (accountId: string) => ["multisig", accountId, "thresholds"] as const,
  },
  contract: {
    all: () => ["contract"] as const,
    status: () => ["contract", "status"] as const,
    admin: () => ["contract", "admin"] as const,
    upgrade: () => ["contract", "upgrade"] as const,
    guardians: () => ["contract", "guardians"] as const,
    recovery: () => ["contract", "recovery"] as const,
    guardianChange: () => ["contract", "guardianChange"] as const,
    assets: (accountId: string) => ["contract", "assets", accountId] as const,
    allowances: (accountId: string) => ["contract", "allowances", accountId] as const,
    allowance: (accountId: string, assetCode: string) => ["contract", "allowances", accountId, assetCode] as const,
    pendingLimit: (accountId: string, assetCode: string, issuer?: string) =>
      issuer
        ? (["contract", "pendingLimit", accountId, assetCode, issuer] as const)
        : (["contract", "pendingLimit", accountId, assetCode] as const),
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
    all: () => ["resolve"] as const,
    address: (address: string) => ["resolve", address] as const,
  },
  wallet: {
    all: () => ["wallet"] as const,
    paymentRequest: (uri: string) => ["wallet", "payment-request", uri] as const,
    paths: (accountId: string, mode: string, sendAsset: string, destAsset: string, amount: string) =>
      ["wallet", "paths", accountId, mode, sendAsset, destAsset, amount] as const,
  },
} as const;

export interface MutationInvalidationContext {
  accountId?: string;
  txHash?: string;
  pendingTxId?: string;
  assetCode?: string;
}

const accountKeys = (ctx: MutationInvalidationContext): readonly QueryKey[] =>
  ctx.accountId ? [queryKeys.account.all(ctx.accountId)] : [];

const accountAndPendingKeys = (ctx: MutationInvalidationContext): readonly QueryKey[] => {
  const keys: QueryKey[] = [];
  if (ctx.accountId) {
    keys.push(queryKeys.account.all(ctx.accountId));
    keys.push(queryKeys.pendingTxs.all(ctx.accountId));
    keys.push(queryKeys.multisig.all(ctx.accountId));
  }
  if (ctx.txHash) {
    keys.push(queryKeys.transactions.detail(ctx.txHash, ctx.accountId));
    keys.push(queryKeys.transactions.status(ctx.txHash));
    keys.push(queryKeys.transactions.signatures(ctx.txHash));
  }
  return keys;
};

const pendingTxKeys = (ctx: MutationInvalidationContext): readonly QueryKey[] => {
  if (!ctx.accountId) return [];
  const keys: QueryKey[] = [queryKeys.pendingTxs.list(ctx.accountId)];
  if (ctx.pendingTxId) keys.push(queryKeys.pendingTxs.detail(ctx.accountId, ctx.pendingTxId));
  return keys;
};

const contractAccountKeys = (ctx: MutationInvalidationContext): readonly QueryKey[] => {
  const keys: QueryKey[] = [...accountKeys(ctx)];
  if (ctx.accountId) {
    keys.push(queryKeys.contract.assets(ctx.accountId));
    keys.push(queryKeys.contract.allowances(ctx.accountId));
    if (ctx.assetCode) {
      keys.push(queryKeys.contract.pendingLimit(ctx.accountId, ctx.assetCode));
    }
  }
  return keys;
};

const contractGovernanceKeys = (ctx: MutationInvalidationContext): readonly QueryKey[] => [
  queryKeys.contract.admin(),
  queryKeys.contract.guardians(),
  queryKeys.contract.guardianChange(),
  queryKeys.contract.recovery(),
  queryKeys.contract.upgrade(),
  queryKeys.config.app(),
  ...accountKeys(ctx),
];

/**
 * Canonical mapping from every mutating API operation to the React Query
 * keys it invalidates. Read-only POST helpers (builders, dry-runs, prechecks)
 * intentionally map to no invalidations.
 */
export const mutationInvalidations = {
  // Account
  "account.muxed": () => [],
  "account.buildClaim": () => [],
  "account.buildReclaim": () => [],
  "account.closeDryRun": () => [],
  "account.buildClose": () => [],
  // Auth
  "auth.submitChallenge": (ctx: MutationInvalidationContext) => [queryKeys.auth.all(), ...accountKeys(ctx)],
  "auth.refresh": () => [],
  "auth.logout": () => [queryKeys.auth.all()],
  // Contract (read-only builders map to [])
  "contract.buildAddAsset": () => [],
  "contract.buildRemoveAsset": () => [],
  "contract.buildSetSpendLimit": () => [],
  "contract.buildCancelSpendLimit": () => [],
  "contract.buildAddGuardian": () => [],
  "contract.buildRemoveGuardian": () => [],
  "contract.buildApplyGuardianChange": () => [],
  "contract.buildCancelGuardianChange": () => [],
  "contract.buildSetRecoveryConfig": () => [],
  "contract.buildProposeUpgrade": () => [],
  "contract.buildExecuteUpgrade": () => [],
  "contract.buildInitiateRecovery": () => [],
  "contract.buildApproveRecovery": () => [],
  "contract.buildRevokeRecoveryApproval": () => [],
  "contract.buildExecuteRecovery": () => [],
  "contract.buildCancelRecovery": () => [],
  "contract.buildProposeAdmin": () => [],
  "contract.buildAcceptAdmin": () => [],
  "contract.buildCancelAdminTransfer": () => [],
  "contract.submit": (ctx: MutationInvalidationContext) => [
    ...accountAndPendingKeys(ctx),
    ...contractAccountKeys(ctx),
    ...contractGovernanceKeys(ctx),
    queryKeys.contract.status(),
  ],
  // Dev (testnet)
  "dev.fund": accountKeys,
  // Devices
  "devices.register": (ctx: MutationInvalidationContext) => (ctx.accountId ? [queryKeys.devices.all(ctx.accountId)] : []),
  "devices.remove": (ctx: MutationInvalidationContext) => (ctx.accountId ? [queryKeys.devices.all(ctx.accountId)] : []),
  // Email
  "email.submit": (ctx: MutationInvalidationContext) => (ctx.accountId ? [queryKeys.email.all(ctx.accountId)] : []),
  "email.verify": (ctx: MutationInvalidationContext) => (ctx.accountId ? [queryKeys.email.all(ctx.accountId)] : []),
  // Multisig
  "multisig.buildSetOptions": () => [],
  "multisig.submit": accountAndPendingKeys,
  // Pending transactions
  "pendingTxs.create": pendingTxKeys,
  "pendingTxs.addSignatures": pendingTxKeys,
  "pendingTxs.submit": (ctx: MutationInvalidationContext) => [...pendingTxKeys(ctx), ...accountAndPendingKeys(ctx)],
  "pendingTxs.cancel": pendingTxKeys,
  // Preferences
  "preferences.update": (ctx: MutationInvalidationContext) =>
    ctx.accountId ? [queryKeys.preferences.all(ctx.accountId)] : [],
  // Wallet
  "wallet.buildSend": () => [],
  "wallet.buildStrictSend": () => [],
  "wallet.buildStrictReceive": () => [],
  "wallet.precheck": () => [],
  "wallet.strictSendPaths": () => [],
  "wallet.strictReceivePaths": () => [],
  "wallet.createPaymentRequest": () => [],
  "wallet.parsePaymentRequest": () => [],
  "wallet.buildTrustline": () => [],
  "wallet.sponsorFee": (ctx: MutationInvalidationContext) => {
    const keys: QueryKey[] = [...accountAndPendingKeys(ctx)];
    if (ctx.accountId) keys.push(queryKeys.swap.all(ctx.accountId));
    return keys;
  },
  "wallet.submit": (ctx: MutationInvalidationContext) => {
    const keys: QueryKey[] = [...accountAndPendingKeys(ctx)];
    if (ctx.accountId) {
      keys.push(queryKeys.swap.all(ctx.accountId));
      keys.push(queryKeys.transactions.accountStatuses(ctx.accountId));
    }
    return keys;
  },
} as const satisfies Record<string, (ctx: MutationInvalidationContext) => readonly QueryKey[]>;

export type MutationName = keyof typeof mutationInvalidations;

/** Return the deduplicated list of query keys invalidated by `mutation`. */
export function getInvalidationKeys(mutation: MutationName, ctx: MutationInvalidationContext = {}): QueryKey[] {
  const seen = new Set<string>();
  const result: QueryKey[] = [];
  for (const key of mutationInvalidations[mutation](ctx)) {
    const serialized = JSON.stringify(key);
    if (seen.has(serialized)) continue;
    seen.add(serialized);
    result.push(key);
  }
  return result;
}

/** Invalidate every query key affected by `mutation` on `queryClient`. */
export async function invalidateMutationQueries(
  queryClient: QueryClient,
  mutation: MutationName,
  ctx: MutationInvalidationContext = {},
): Promise<void> {
  const keys = getInvalidationKeys(mutation, ctx);
  await Promise.all(keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
}
