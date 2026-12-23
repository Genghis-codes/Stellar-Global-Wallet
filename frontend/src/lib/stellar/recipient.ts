import type { Horizon } from "@stellar/stellar-sdk";
import { isAccountId, isContractId, isFederationAddress, isMuxedAddress } from "./address";

/** What a "send to" input contains. */
export type RecipientKind = "empty" | "account" | "muxed" | "federation" | "contract" | "invalid";

export function classifyRecipient(input: string): RecipientKind {
  const value = input.trim();
  if (value === "") return "empty";
  if (isAccountId(value)) return "account";
  if (isMuxedAddress(value)) return "muxed";
  if (isFederationAddress(value)) return "federation";
  if (isContractId(value)) return "contract";
  return "invalid";
}

/**
 * A user-facing error for a recipient the send flow cannot pay, or null.
 * Federation addresses are syntactically checked here and resolved by the
 * backend (/api/v1/resolve).
 */
export function recipientError(input: string): string | null {
  switch (classifyRecipient(input)) {
    case "empty":
      return "Enter a recipient.";
    case "contract":
      return "Contract (C...) addresses can't receive classic payments.";
    case "invalid": {
      const value = input.trim();
      if (/^[GM]/.test(value) && /^[A-Z2-7]+$/.test(value)) {
        return "This address is incomplete or has a typo (checksum failed).";
      }
      return "Enter a Stellar address (G... or M...) or a federation address (name*domain.com).";
    }
    default:
      return null;
  }
}

export interface RecipientCheckResult {
  valid: boolean;
  memoRequired: boolean;
  error?: string;
}

/**
 * SEP-29: check whether the recipient account requires a memo by inspecting
 * its `config.memo_required` data entry.
 */
export async function isMemoRequired(
  server: Horizon.Server,
  accountId: string,
): Promise<boolean> {
  try {
    const account = await server.loadAccount(accountId);
    const data = account.data_attr ?? {};
    const value = data["config.memo_required"];
    if (value === undefined) {
      return false;
    }
    // Horizon returns data_attr values base64-encoded.
    const decoded = Buffer.from(value, "base64").toString("utf8").trim();
    return decoded === "1" || decoded.toLowerCase() === "true";
  } catch {
    // Account not found / network error: do not block on unknown state.
    return false;
  }
}

export async function validateRecipient(
  server: Horizon.Server,
  accountId: string,
): Promise<RecipientCheckResult> {
  if (!accountId || !accountId.startsWith("G") || accountId.length !== 56) {
    return { valid: false, memoRequired: false, error: "Invalid recipient address" };
  }
  const memoRequired = await isMemoRequired(server, accountId);
  return { valid: true, memoRequired };
}
