import type { PaymentPath, PathAssetHop } from "@/lib/api/endpoints/wallet";
import { STROOPS_PER_UNIT, compareAmounts, fromStroops, toStroops } from "./amount";

/** Path-finding results (Horizon records relayed by /wallet/paths/*) to backend asset ids. */

/** Default lifetime of a path quote before it must be refreshed. */
export const QUOTE_TTL_MS = 30_000;

export function hopAssetId(hop: PathAssetHop): string {
  return hop.asset_type === "native" || !hop.asset_code || !hop.asset_issuer ? "XLM" : `${hop.asset_code}:${hop.asset_issuer}`;
}

export function sourceAssetId(path: PaymentPath): string {
  return hopAssetId({ asset_type: path.source_asset_type, asset_code: path.source_asset_code, asset_issuer: path.source_asset_issuer });
}

export function destinationAssetId(path: PaymentPath): string {
  return hopAssetId({
    asset_type: path.destination_asset_type,
    asset_code: path.destination_asset_code,
    asset_issuer: path.destination_asset_issuer,
  });
}

/** Intermediate hops as "CODE:ISSUER"/"XLM" ids, the format the build routes take. */
export function pathAssetIds(path: PaymentPath): string[] {
  return path.path.map(hopAssetId);
}

/**
 * Best route between two assets: the most received for strict-send, the
 * least spent for strict-receive. Records for other assets are ignored.
 */
export function bestPath(
  paths: PaymentPath[],
  mode: "strict-send" | "strict-receive",
  sendAsset: string,
  destAsset: string,
): PaymentPath | null {
  const matching = paths.filter((path) => sourceAssetId(path) === sendAsset && destinationAssetId(path) === destAsset);
  return matching.reduce<PaymentPath | null>((best, path) => {
    if (!best) return path;
    return mode === "strict-send"
      ? compareAmounts(path.destination_amount, best.destination_amount) > 0
        ? path
        : best
      : compareAmounts(path.source_amount, best.source_amount) < 0
        ? path
        : best;
  }, null);
}

/** Units of the destination asset per unit of the source, truncated to 7 decimals. */
export function exchangeRate(path: PaymentPath): string {
  const send = toStroops(path.source_amount);
  if (send === 0n) return "0";
  return fromStroops((toStroops(path.destination_amount) * STROOPS_PER_UNIT) / send);
}

/** A path quote paired with the timestamp at which it stops being valid. */
export interface PathQuote {
  path: PaymentPath;
  expiresAt: number;
}

/** Wrap a path in a quote that expires after `ttlMs` (defaults to QUOTE_TTL_MS). */
export function createPathQuote(path: PaymentPath, ttlMs: number = QUOTE_TTL_MS, now: number = Date.now()): PathQuote {
  return { path, expiresAt: now + ttlMs };
}

/** True once the quote's expiry has passed. */
export function isQuoteExpired(quote: PathQuote, now: number = Date.now()): boolean {
  return now >= quote.expiresAt;
}

/**
 * Return a fresh quote, re-running path finding only when the current quote
 * has expired. Call this immediately before signing a path payment.
 */
export async function ensureFreshQuote(
  quote: PathQuote | null,
  findPaths: () => Promise<PaymentPath[]>,
  mode: "strict-send" | "strict-receive",
  sendAsset: string,
  destAsset: string,
  ttlMs: number = QUOTE_TTL_MS,
  now: number = Date.now(),
): Promise<PathQuote | null> {
  if (quote && !isQuoteExpired(quote, now)) return quote;
  const fresh = bestPath(await findPaths(), mode, sendAsset, destAsset);
  return fresh ? createPathQuote(fresh, ttlMs, now) : null;
}
