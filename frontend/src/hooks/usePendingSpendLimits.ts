"use client";

import { useQueries } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { SpendAllowance } from "@/lib/api/endpoints/contract";
import type { PendingSpendLimit } from "@/lib/contract/spendLimit";
import { queryKeys } from "@/lib/query/keys";

/** Re-check queued increases this often (they can be cancelled by a guardian elsewhere). */
const PENDING_REFRESH_MS = 60_000;

/**
 * Queued (24 h delayed) spend-limit increases for each asset of the wallet,
 * read from the contract. `previousLimit` is the limit in force until then.
 */
export function usePendingSpendLimits(account: string, allowances: SpendAllowance[] | undefined) {
  const list = allowances ?? [];
  return useQueries({
    queries: list.map((allowance) => ({
      queryKey: queryKeys.contract.pendingLimit(account, allowance.assetCode),
      queryFn: ({ signal }: { signal: AbortSignal }) => api.contract.pendingSpendLimit(account, allowance.assetCode, undefined, signal),
      refetchInterval: PENDING_REFRESH_MS,
    })),
    combine: (results) => ({
      items: results.flatMap((result, index): PendingSpendLimit[] => {
        const pending = result.data?.pending;
        const allowance = list[index];
        if (!pending || !allowance) return [];
        return [
          {
            assetCode: allowance.assetCode,
            limit: pending.unlimited ? "0" : pending.limitStroops,
            previousLimit: allowance.limit,
            effectiveAt: pending.effectiveAt,
          },
        ];
      }),
      isError: results.some((result) => result.isError),
    }),
  });
}
