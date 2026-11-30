import type { PaymentHistoryItem } from "@/lib/api/endpoints/account";
import { fromStroops, toStroops } from "@/lib/stellar/amount";

/**
 * Spending analytics computed in the browser from the payments feed
 * (`GET /account/:id/payments`). Amounts are summed exactly in stroops.
 * Payments to self (swaps) are ignored: they move value between assets,
 * not in or out of the wallet.
 */

export type AnalyticsRange = "30d" | "90d" | "1y" | "all";

export const RANGE_DAYS: Record<AnalyticsRange, number | null> = { "30d": 30, "90d": 90, "1y": 365, all: null };

export interface FlowTotals {
  /** Asset id: "XLM" or "CODE:ISSUER". */
  asset: string;
  sent: string;
  received: string;
  /** received - sent (may be negative). */
  net: string;
  count: number;
}

export interface MonthBucket {
  /** "YYYY-MM" (UTC). */
  month: string;
  sent: string;
  received: string;
}

export interface Counterparty {
  address: string;
  sent: string;
  received: string;
  count: number;
}

export interface SpendingSummary {
  totals: FlowTotals[];
  months: MonthBucket[];
  counterparties: Counterparty[];
  /** Payments that fell into the range and the asset filter. */
  count: number;
  /** The oldest timestamp in the input; when older than the range start, the range is fully covered. */
  oldest: string | null;
}

export interface Flow {
  direction: "in" | "out";
  asset: string;
  stroops: bigint;
  counterparty: string;
  createdAt: string;
}

function assetOf(item: PaymentHistoryItem): string {
  if (item.assetType === "native" || (!item.assetType && !item.assetCode)) return "XLM";
  return item.assetIssuer ? `${item.assetCode}:${item.assetIssuer}` : (item.assetCode ?? "XLM");
}

/** The wallet-relative movement in a payment, or null when it has no amount or is to self. */
export function toFlow(item: PaymentHistoryItem, account: string): Flow | null {
  if (!item.amount || !item.from || !item.to || item.from === item.to) return null;
  let stroops: bigint;
  try {
    stroops = toStroops(item.amount);
  } catch {
    return null;
  }
  if (item.from === account) return { direction: "out", asset: assetOf(item), stroops, counterparty: item.to, createdAt: item.createdAt };
  if (item.to === account) return { direction: "in", asset: assetOf(item), stroops, counterparty: item.from, createdAt: item.createdAt };
  return null;
}

export function rangeStart(range: AnalyticsRange, now: Date = new Date()): Date | null {
  const days = RANGE_DAYS[range];
  return days === null ? null : new Date(now.getTime() - days * 86_400_000);
}

function monthKey(iso: string): string {
  return iso.slice(0, 7);
}

/** Every "YYYY-MM" from `from` to `to` inclusive, so charts have no gaps. */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.split("-").map(Number) as [number, number];
  const [ty, tm] = to.split("-").map(Number) as [number, number];
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

export interface SummariseOptions {
  range: AnalyticsRange;
  /** Restrict months and counterparties to one asset; totals always cover every asset. */
  asset?: string;
  now?: Date;
  topCounterparties?: number;
}

export function summariseSpending(items: PaymentHistoryItem[], account: string, options: SummariseOptions): SpendingSummary {
  const now = options.now ?? new Date();
  const start = rangeStart(options.range, now);
  const totals = new Map<string, { sent: bigint; received: bigint; count: number }>();
  const months = new Map<string, { sent: bigint; received: bigint }>();
  const parties = new Map<string, { sent: bigint; received: bigint; count: number }>();
  let oldest: string | null = null;
  let count = 0;

  for (const item of items) {
    if (!oldest || item.createdAt < oldest) oldest = item.createdAt;
    const flow = toFlow(item, account);
    if (!flow) continue;
    if (start && new Date(flow.createdAt) < start) continue;

    const total = totals.get(flow.asset) ?? { sent: 0n, received: 0n, count: 0 };
    if (flow.direction === "out") total.sent += flow.stroops;
    else total.received += flow.stroops;
    total.count++;
    totals.set(flow.asset, total);

    if (options.asset && flow.asset !== options.asset) continue;
    count++;
    const month = months.get(monthKey(flow.createdAt)) ?? { sent: 0n, received: 0n };
    const party = parties.get(flow.counterparty) ?? { sent: 0n, received: 0n, count: 0 };
    if (flow.direction === "out") {
      month.sent += flow.stroops;
      party.sent += flow.stroops;
    } else {
      month.received += flow.stroops;
      party.received += flow.stroops;
    }
    party.count++;
    months.set(monthKey(flow.createdAt), month);
    parties.set(flow.counterparty, party);
  }

  const monthKeys = [...months.keys()].sort();
  const firstMonth = start ? monthKey(start.toISOString()) : monthKeys[0];
  const series =
    firstMonth && monthKeys.length > 0
      ? monthsBetween(firstMonth < monthKeys[0]! ? firstMonth : monthKeys[0]!, monthKey(now.toISOString()))
      : [];

  return {
    totals: [...totals.entries()]
      .map(([asset, t]) => ({
        asset,
        sent: fromStroops(t.sent),
        received: fromStroops(t.received),
        net: fromStroops(t.received - t.sent),
        count: t.count,
      }))
      .sort((a, b) => b.count - a.count || a.asset.localeCompare(b.asset)),
    months: series.map((month) => {
      const m = months.get(month);
      return { month, sent: fromStroops(m?.sent ?? 0n), received: fromStroops(m?.received ?? 0n) };
    }),
    counterparties: [...parties.entries()]
      .sort(([, a], [, b]) => {
        const diff = b.sent + b.received - (a.sent + a.received);
        return diff > 0n ? 1 : diff < 0n ? -1 : b.count - a.count;
      })
      .slice(0, options.topCounterparties ?? 5)
      .map(([address, p]) => ({ address, sent: fromStroops(p.sent), received: fromStroops(p.received), count: p.count })),
    count,
    oldest,
  };
}

/** Whether the loaded history reaches back past the start of `range`. */
export function coversRange(summary: Pick<SpendingSummary, "oldest">, range: AnalyticsRange, hasMore: boolean, now?: Date): boolean {
  if (!hasMore) return true;
  const start = rangeStart(range, now);
  return start !== null && summary.oldest !== null && new Date(summary.oldest) < start;
}
