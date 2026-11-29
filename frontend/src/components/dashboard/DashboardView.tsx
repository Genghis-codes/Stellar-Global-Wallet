"use client";

import { useState } from "react";
import Link from "next/link";
import { ReceiveIcon, RefreshIcon, SendIcon } from "@/components/icons";
import { PageHeader } from "@/components/layout/PageHeader";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton } from "@/components/ui/Skeleton";
import { describeError } from "@/lib/api/errors";
import { isUnfundedAccountError, useAccountReserves, useCurrentAccount } from "@/hooks/useAccount";
import { usePortfolioValue } from "@/hooks/usePrices";
import { RecentActivityCard } from "@/components/activity/RecentActivityCard";
import { PendingClaimablesCard } from "@/components/claimable/PendingClaimablesCard";
import { useHiddenAssets } from "@/hooks/useAssets";
import { BalanceList } from "./BalanceList";
import { BalanceSummary } from "./BalanceSummary";
import { PriceDetailModal } from "@/components/prices/PriceDetailModal";
import { PortfolioValueCard } from "./PortfolioValueCard";
import { UnfundedAccount } from "./UnfundedAccount";

/** Send / Receive shortcuts, styled like small secondary buttons. */
const QUICK_ACTION =
  "inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-sm font-medium text-fg hover:bg-surface-muted";

export function DashboardView() {
  const account = useCurrentAccount();
  const reserves = useAccountReserves(account);
  const { hidden } = useHiddenAssets();
  const portfolio = usePortfolioValue(account);
  const [priceFor, setPriceFor] = useState<{ asset: string; amount: string } | null>(null);
  const xlm = reserves.data?.balances.find((line) => line.asset_type === "native")?.balance ?? "0";

  return (
    <>
      <PageHeader
        title="Dashboard"
        description="Your balances on the Stellar network."
        actions={
          <>
            <Link href="/send" className={QUICK_ACTION}>
              <SendIcon className="h-4 w-4" /> Send
            </Link>
            <Link href="/receive" className={QUICK_ACTION}>
              <ReceiveIcon className="h-4 w-4" /> Receive
            </Link>
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<RefreshIcon className="h-4 w-4" />}
              loading={reserves.isFetching}
              onClick={() => void reserves.refetch()}
            >
              Refresh
            </Button>
          </>
        }
      />

      {reserves.isPending ? (
        <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading balances">
          <Skeleton className="h-32 rounded-[var(--radius-card)]" />
          <Skeleton className="h-64 rounded-[var(--radius-card)]" />
        </div>
      ) : reserves.isError ? (
        isUnfundedAccountError(reserves.error) ? (
          <UnfundedAccount account={account} />
        ) : (
          <EmptyState
            title="Couldn't load your balances"
            description={describeError(reserves.error)}
            action={<Button onClick={() => void reserves.refetch()}>Try again</Button>}
          />
        )
      ) : (
        <div className="flex flex-col gap-4">
          <PortfolioValueCard portfolio={portfolio} />
          <BalanceSummary xlmBalance={xlm} reserves={reserves.data.reserves} />
          <PendingClaimablesCard account={account} />
          <BalanceList
            balances={reserves.data.balances}
            hidden={hidden}
            valuations={
              portfolio.valuation ? new Map(portfolio.valuation.holdings.map((h) => [h.asset, h])) : undefined
            }
            currency={portfolio.currency}
            onShowPrice={portfolio.enabled ? (asset, amount) => setPriceFor({ asset, amount }) : undefined}
          />
          <RecentActivityCard account={account} />
          {priceFor && (
            <PriceDetailModal
              asset={priceFor.asset}
              amount={priceFor.amount}
              currency={portfolio.currency}
              onClose={() => setPriceFor(null)}
            />
          )}
        </div>
      )}
    </>
  );
}
