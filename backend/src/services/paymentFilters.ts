/**
 * Server-side filters for GET /account/:id/payments and /account/:id/activity.
 *
 * Horizon's /payments endpoint can't filter by asset, direction or date, so
 * with filters active the payments are scanned page by page (see
 * `scanPayments`) until `limit` matches are found, history runs out, the
 * scan passes `since`, or HISTORY_SCAN_CAP records were examined.
 */
import type { AssetFilter } from "./transactionHistory";

/** Horizon operation types the /payments endpoint returns. */
export const PAYMENT_TYPES = [
  "payment",
  "create_account",
  "path_payment_strict_send",
  "path_payment_strict_receive",
  "account_merge",
] as const;
export type PaymentType = (typeof PAYMENT_TYPES)[number];

export const PAYMENT_DIRECTIONS = ["in", "out", "self"] as const;
export type PaymentDirection = (typeof PAYMENT_DIRECTIONS)[number];

export interface PaymentFilters {
  types?: string[];
  assets?: AssetFilter[];
  directions?: PaymentDirection[];
  /** Inclusive lower bound on createdAt. */
  since?: Date;
  /** Exclusive upper bound on createdAt. */
  until?: Date;
}

/** The fields filtering needs (a PaymentHistoryItem satisfies it). */
export interface FilterablePayment {
  type: string;
  createdAt: string;
  from?: string;
  to?: string;
  assetType?: string;
  assetCode?: string;
  assetIssuer?: string;
  sourceAssetType?: string;
  sourceAssetCode?: string;
  sourceAssetIssuer?: string;
  pagingToken?: string;
}

export function hasPaymentFilters(filters: PaymentFilters | undefined): boolean {
  return Boolean(
    filters &&
      (filters.types?.length || filters.assets?.length || filters.directions?.length || filters.since || filters.until)
  );
}

export function paymentDirection(item: Pick<FilterablePayment, "from" | "to">, account: string): PaymentDirection {
  if (item.from === account && item.to === account) return "self";
  return item.to === account ? "in" : "out";
}

function assetMatches(type: string | undefined, code: string | undefined, issuer: string | undefined, f: AssetFilter) {
  if (!type) return false;
  if (f.kind === "native") return type === "native";
  if (type === "native") return false;
  if (f.kind === "code") return code?.toUpperCase() === f.code.toUpperCase();
  return code === f.code && issuer === f.issuer;
}

export function matchesPaymentFilters(item: FilterablePayment, account: string, filters: PaymentFilters): boolean {
  if (filters.types?.length && !filters.types.includes(item.type)) return false;
  if (filters.directions?.length && !filters.directions.includes(paymentDirection(item, account))) return false;
  if (filters.assets?.length) {
    const ok = filters.assets.some(
      (f) =>
        assetMatches(item.assetType, item.assetCode, item.assetIssuer, f) ||
        assetMatches(item.sourceAssetType, item.sourceAssetCode, item.sourceAssetIssuer, f)
    );
    if (!ok) return false;
  }
  const t = Date.parse(item.createdAt);
  if (filters.since && t < filters.since.getTime()) return false;
  if (filters.until && t >= filters.until.getTime()) return false;
  return true;
}

export interface ScanResult<T> {
  items: T[];
  next: string | undefined;
  hasMore: boolean;
  scanCapped: boolean;
  scanned: number;
}

/**
 * Collect up to `limit` matching payments, newest first. `next` is the
 * paging token of the last record *examined*, so resuming never skips any.
 */
export async function scanPayments<T extends FilterablePayment>(
  fetchPage: (cursor: string | undefined, pageSize: number) => Promise<T[]>,
  options: { account: string; limit: number; cursor?: string; filters: PaymentFilters; scanCap: number; pageSize?: number }
): Promise<ScanResult<T>> {
  const { account, limit, filters, scanCap } = options;
  const pageSizeCap = options.pageSize ?? 200;
  const items: T[] = [];
  let cursor = options.cursor;
  let scanned = 0;

  for (;;) {
    const remaining = scanCap - scanned;
    if (remaining <= 0) return { items, next: cursor, hasMore: true, scanCapped: true, scanned };
    const pageSize = Math.min(pageSizeCap, remaining);
    const page = await fetchPage(cursor, pageSize);

    for (const item of page) {
      scanned++;
      cursor = item.pagingToken ?? cursor;
      // Newest first: once past `since`, nothing older can match.
      if (filters.since && Date.parse(item.createdAt) < filters.since.getTime()) {
        return { items, next: undefined, hasMore: false, scanCapped: false, scanned };
      }
      if (matchesPaymentFilters(item, account, filters)) {
        items.push(item);
        if (items.length === limit) return { items, next: cursor, hasMore: true, scanCapped: false, scanned };
      }
    }
    if (page.length < pageSize) return { items, next: undefined, hasMore: false, scanCapped: false, scanned };
  }
}
