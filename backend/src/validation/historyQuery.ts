/**
 * Query-param parsing for GET /api/v1/account/:publicKey/history (#61).
 *
 * Each validator throws with a field-specific message so express-validator
 * reports it through the shared VALIDATION_ERROR envelope.
 */
import { StrKey } from "@stellar/stellar-sdk";
import { AssetFilter } from "../services/transactionHistory";
import {
  PAYMENT_DIRECTIONS,
  PAYMENT_TYPES,
  PaymentDirection,
  PaymentFilters,
  PaymentType,
} from "../services/paymentFilters";

/** Max comma-separated values accepted for a list filter. */
const MAX_LIST_VALUES = 10;
const ASSET_CODE = /^[A-Za-z0-9]{1,12}$/;

function splitList(raw: unknown): string[] {
  if (typeof raw !== "string") throw new Error("must be a string");
  const values = raw.split(",").map((v) => v.trim()).filter(Boolean);
  if (values.length === 0) throw new Error("must not be empty");
  if (values.length > MAX_LIST_VALUES) throw new Error(`accepts at most ${MAX_LIST_VALUES} comma-separated values`);
  return values;
}

/** Checksum-validated (not just shape-checked) G... address. */
export function isValidAccountId(value: unknown): boolean {
  return typeof value === "string" && StrKey.isValidEd25519PublicKey(value);
}

function parseAssetToken(token: string): AssetFilter {
  if (token.toUpperCase() === "XLM" || token.toLowerCase() === "native") {
    return { kind: "native" };
  }
  const [code, issuer, ...rest] = token.split(":");
  if (rest.length > 0 || !ASSET_CODE.test(code)) {
    throw new Error(`"${token}" is not a valid asset; use XLM, CODE or CODE:ISSUER`);
  }
  if (issuer === undefined) return { kind: "code", code };
  if (!isValidAccountId(issuer)) {
    throw new Error(`"${token}" has an invalid issuer; it must be a valid G... address`);
  }
  return { kind: "exact", code, issuer };
}

export function validateAssetFilter(raw: unknown): true {
  splitList(raw).forEach(parseAssetToken);
  return true;
}

/** `until` must be after `since` when both are given. */
export function validateDateRange(until: unknown, since: unknown): true {
  if (typeof since === "string" && typeof until === "string" && Date.parse(until) <= Date.parse(since)) {
    throw new Error("until must be later than since");
  }
  return true;
}

// ---------------------------------------------------------------------------
//  Payment / activity filters (GET /account/:id/payments, /activity)
// ---------------------------------------------------------------------------

export function validatePaymentTypeFilter(raw: unknown): true {
  for (const v of splitList(raw)) {
    if (!PAYMENT_TYPES.includes(v as PaymentType)) {
      throw new Error(`"${v}" is not a valid type; expected one of ${PAYMENT_TYPES.join(", ")}`);
    }
  }
  return true;
}

export function validatePaymentDirectionFilter(raw: unknown): true {
  for (const v of splitList(raw)) {
    if (!PAYMENT_DIRECTIONS.includes(v as PaymentDirection)) {
      throw new Error(`"${v}" is not a valid direction; expected one of ${PAYMENT_DIRECTIONS.join(", ")}`);
    }
  }
  return true;
}

export function parsePaymentFilters(query: Record<string, unknown>): PaymentFilters {
  const filters: PaymentFilters = {};
  if (typeof query.asset === "string") filters.assets = splitList(query.asset).map(parseAssetToken);
  if (typeof query.type === "string") filters.types = splitList(query.type);
  if (typeof query.direction === "string") {
    filters.directions = splitList(query.direction) as PaymentDirection[];
  }
  if (typeof query.since === "string") filters.since = new Date(query.since);
  if (typeof query.until === "string") filters.until = new Date(query.until);
  return filters;
}
