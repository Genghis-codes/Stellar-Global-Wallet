import { fromStroops, isValidAmount, toStroops } from "@/lib/stellar/amount";

/**
 * Spend-limit rules of the globe-wallet contract (`set_spend_limit`,
 * contract/contracts/globe-wallet/src/lib.rs, issue #176):
 *
 * - Limits are a rolling 24 h cap per asset, stored in stroops; 0 = unlimited.
 * - A decrease (any non-zero limit ≤ the current one, or any non-zero limit
 *   while unlimited) applies at once and discards a queued increase.
 * - An increase, or switching to unlimited, is queued for 24 h
 *   (`SPEND_LIMIT_INCREASE_DELAY_SECS`). The owner or a guardian can cancel
 *   it (POST /contract/wallet/spend-limit/cancel/build).
 * - A lower limit below what was already spent in the window is rejected
 *   (`SpendLimitExceeded`).
 */

export const SPEND_LIMIT_INCREASE_DELAY_MS = 24 * 60 * 60 * 1000;

export type SpendLimitChange = "decrease" | "increase" | "noop";

/** How the contract will treat moving from `current` to `next` (both stroops; 0 = unlimited). */
export function classifySpendLimitChange(current: bigint, next: bigint): SpendLimitChange {
  if (next === current) return "noop";
  if (next !== 0n && (current === 0n || next <= current)) return "decrease";
  return "increase";
}

export interface SpendLimitInput {
  /** Decimal amount to send to the backend ("0" = unlimited). */
  limit: string;
  stroops: bigint;
  change: SpendLimitChange;
}

/**
 * Validate a limit typed by the user against the current allowance.
 * `unlimited` ignores the text and asks to remove the limit.
 */
export function parseSpendLimitInput(
  raw: string,
  current: { limit: string; spent: string },
  unlimited = false,
): SpendLimitInput | { error: string } {
  const currentStroops = BigInt(current.limit);
  if (unlimited) {
    return { limit: "0", stroops: 0n, change: classifySpendLimitChange(currentStroops, 0n) };
  }
  const text = raw.trim();
  if (!isValidAmount(text) || toStroops(text) === 0n) {
    return { error: "Enter an amount greater than 0 with up to 7 decimals." };
  }
  const stroops = toStroops(text);
  const change = classifySpendLimitChange(currentStroops, stroops);
  if (change === "decrease" && stroops < BigInt(current.spent)) {
    return {
      error: `You've already spent ${fromStroops(current.spent)} in the last 24 hours; the limit can't be lower than that.`,
    };
  }
  return { limit: fromStroops(stroops), stroops, change };
}

/** A queued increase read from the contract (GET .../spend-limit/pending/:assetCode). */
export interface PendingSpendLimit {
  assetCode: string;
  /** New limit in stroops ("0" = unlimited). */
  limit: string;
  /** Limit in force until then, in stroops. */
  previousLimit: string;
  /** ISO time the increase takes effect. */
  effectiveAt: string;
}

export interface TimeUntilEffective {
  /** Total milliseconds remaining (0 when already past). */
  ms: number;
  hours: number;
  minutes: number;
  seconds: number;
  /** True when effectiveAt is in the past relative to `now`. */
  elapsed: boolean;
}

/**
 * How long until a pending limit change takes effect.
 *
 * Both arguments are millisecond timestamps (or ISO strings).
 * Returns zeroed fields when `effectiveAt` is already in the past.
 *
 * Failure modes:
 * - `effectiveAt` is unparseable → treats it as already elapsed.
 * - `now` is after `effectiveAt` → elapsed: true, all counts zero.
 * - Clock skew: callers should use server-supplied ledger-close time for
 *   `effectiveAt`; small skews (<1 s) only affect the display, not safety.
 */
export function timeUntilEffective(
  effectiveAt: string | number,
  now: string | number = Date.now(),
): TimeUntilEffective {
  const target = new Date(effectiveAt).getTime();
  const current = typeof now === "number" ? now : new Date(now).getTime();

  if (!isFinite(target) || current >= target) {
    return { ms: 0, hours: 0, minutes: 0, seconds: 0, elapsed: true };
  }

  const ms = target - current;
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return { ms, hours, minutes, seconds, elapsed: false };
}
