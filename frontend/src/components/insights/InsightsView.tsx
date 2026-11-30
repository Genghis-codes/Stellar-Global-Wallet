"use client";

import { useEffect, useMemo, useState } from "react";
import { ChartIcon } from "@/components/icons";
import { PageHeader } from "@/components/layout/PageHeader";
import { AddressDisplay, AmountDisplay, Button, Card, CardBody, CardHeader, EmptyState, Select, Skeleton } from "@/components/ui";
import { usePaymentsFeed } from "@/hooks/useActivity";
import { useCurrentAccount } from "@/hooks/useAccount";
import { useContacts } from "@/hooks/useContacts";
import { coversRange, summariseSpending, type AnalyticsRange } from "@/lib/analytics/spending";
import { describeError } from "@/lib/api";
import { MonthlyFlowChart } from "./MonthlyFlowChart";

/** At most this many feed pages (×25 payments) are fetched automatically for a range. */
export const MAX_AUTO_PAGES = 20;

const RANGES: Array<{ id: AnalyticsRange; label: string }> = [
  { id: "30d", label: "30 days" },
  { id: "90d", label: "90 days" },
  { id: "1y", label: "1 year" },
  { id: "all", label: "All time" },
];

function assetCode(asset: string): string {
  return asset.split(":")[0] ?? asset;
}

/** Spending analytics: totals per asset, a monthly in/out chart and top counterparties. */
export function InsightsView() {
  const account = useCurrentAccount();
  const feed = usePaymentsFeed(account);
  const { lookup } = useContacts();
  const [range, setRange] = useState<AnalyticsRange>("90d");
  const [asset, setAsset] = useState<string>("");

  const items = useMemo(() => feed.data?.pages.flatMap((page) => page.items) ?? [], [feed.data]);
  const pages = feed.data?.pages.length ?? 0;
  const all = useMemo(() => summariseSpending(items, account, { range }), [items, account, range]);
  const selected = asset && all.totals.some((t) => t.asset === asset) ? asset : (all.totals[0]?.asset ?? "");
  const summary = useMemo(
    () => summariseSpending(items, account, { range, asset: selected || undefined }),
    [items, account, range, selected],
  );
  const covered = coversRange(all, range, Boolean(feed.hasNextPage));
  const autoLimitReached = pages >= MAX_AUTO_PAGES;

  // Pull older pages until the history reaches back past the range start.
  const { fetchNextPage, isFetchingNextPage, hasNextPage, isSuccess } = feed;
  useEffect(() => {
    if (isSuccess && !covered && hasNextPage && !isFetchingNextPage && !autoLimitReached) void fetchNextPage();
  }, [isSuccess, covered, hasNextPage, isFetchingNextPage, autoLimitReached, fetchNextPage]);

  const header = (
    <PageHeader
      title="Insights"
      description="Where your money goes: payments in and out, by month and by counterparty."
      actions={
        <div role="group" aria-label="Time range" className="inline-flex rounded-lg border border-border bg-surface p-0.5">
          {RANGES.map((r) => (
            <button
              key={r.id}
              type="button"
              aria-pressed={range === r.id}
              onClick={() => setRange(r.id)}
              className={
                range === r.id
                  ? "rounded-md bg-primary px-3 py-1 text-sm font-medium text-primary-fg"
                  : "rounded-md px-3 py-1 text-sm text-fg-muted hover:bg-surface-muted hover:text-fg"
              }
            >
              {r.label}
            </button>
          ))}
        </div>
      }
    />
  );

  if (feed.isPending) {
    return (
      <div>
        {header}
        <div className="grid gap-4 sm:grid-cols-3">
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
        </div>
        <Skeleton className="mt-4 h-64" />
      </div>
    );
  }

  if (feed.isError) {
    return (
      <div>
        {header}
        <EmptyState
          title="Couldn't load your payments"
          description={describeError(feed.error)}
          action={<Button onClick={() => void feed.refetch()}>Try again</Button>}
        />
      </div>
    );
  }

  if (all.totals.length === 0 && covered) {
    return (
      <div>
        {header}
        <EmptyState icon={<ChartIcon />} title="No payments in this period" description="Send or receive a payment and it will show up here." />
      </div>
    );
  }

  const selectedTotals = all.totals.find((t) => t.asset === selected);
  const unit = assetCode(selected);

  return (
    <div>
      {header}

      {!covered && (
        <p role="status" className="mb-4 rounded-lg bg-info-soft px-3 py-2 text-sm text-fg">
          {autoLimitReached ? (
            <>
              Showing your latest {items.length} payments; older ones in this period aren&apos;t included.{" "}
              <button type="button" className="font-medium text-primary hover:underline" onClick={() => void fetchNextPage()} disabled={isFetchingNextPage}>
                Load more
              </button>
            </>
          ) : (
            "Loading older payments…"
          )}
        </p>
      )}

      <div className="mb-4 flex items-end gap-3">
        <div className="w-56">
          <Select
            label="Asset"
            value={selected}
            onChange={(e) => setAsset(e.target.value)}
            options={all.totals.map((t) => ({ value: t.asset, label: `${assetCode(t.asset)} (${t.count})` }))}
          />
        </div>
      </div>

      {selectedTotals && (
        <div className="grid gap-4 sm:grid-cols-3">
          <Card>
            <CardBody>
              <p className="text-sm text-fg-muted">Sent</p>
              <p className="mt-1 text-xl font-semibold">
                <AmountDisplay amount={selectedTotals.sent} asset={unit} />
              </p>
            </CardBody>
          </Card>
          <Card>
            <CardBody>
              <p className="text-sm text-fg-muted">Received</p>
              <p className="mt-1 text-xl font-semibold">
                <AmountDisplay amount={selectedTotals.received} asset={unit} />
              </p>
            </CardBody>
          </Card>
          <Card>
            <CardBody>
              <p className="text-sm text-fg-muted">Net</p>
              <p className="mt-1 text-xl font-semibold">
                <AmountDisplay amount={selectedTotals.net} asset={unit} signed />
              </p>
              <p className="mt-1 text-xs text-fg-muted">{selectedTotals.count} payments</p>
            </CardBody>
          </Card>
        </div>
      )}

      <Card className="mt-4">
        <CardHeader title="By month" description={`${unit} sent and received`} />
        <CardBody>
          <MonthlyFlowChart months={summary.months} unit={unit} />
        </CardBody>
      </Card>

      <Card className="mt-4">
        <CardHeader title="Top counterparties" description={`By ${unit} volume in this period`} />
        <CardBody>
          {summary.counterparties.length === 0 ? (
            <p className="text-sm text-fg-muted">No counterparties yet.</p>
          ) : (
            <ol className="divide-y divide-border" aria-label="Top counterparties">
              {summary.counterparties.map((c) => {
                const contact = lookup(c.address);
                return (
                  <li key={c.address} className="flex flex-wrap items-center gap-3 py-2">
                    <div className="min-w-0 flex-1">
                      {contact && <p className="text-sm font-medium text-fg">{contact.name}</p>}
                      <AddressDisplay address={c.address} chars={6} />
                    </div>
                    <div className="text-right text-sm tabular-nums">
                      <p>
                        <span className="text-fg-muted">out </span>
                        <AmountDisplay amount={c.sent} asset={unit} />
                      </p>
                      <p>
                        <span className="text-fg-muted">in </span>
                        <AmountDisplay amount={c.received} asset={unit} />
                      </p>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
