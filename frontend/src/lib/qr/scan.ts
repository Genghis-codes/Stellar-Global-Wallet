import { classifyRecipient } from "@/lib/stellar/recipient";

/**
 * Turn the text of a scanned QR code into something the send flow can use.
 * Wallet QR codes are usually a bare address; payment requests are SEP-7
 * `web+stellar:pay?...` URIs, which go to the /pay page so their
 * signature and warnings are checked by the backend before anything is
 * prefilled.
 */
export type ScanResult =
  | { kind: "recipient"; to: string }
  | { kind: "pay-request"; uri: string }
  | { kind: "invalid"; reason: string };

/** Longest QR payload accepted (a SEP-7 URI with every field is well under this). */
export const MAX_SCAN_LENGTH = 2048;

export function parseScan(raw: string): ScanResult {
  const text = raw.trim();
  if (!text) return { kind: "invalid", reason: "The QR code is empty." };
  if (text.length > MAX_SCAN_LENGTH) return { kind: "invalid", reason: "The QR code holds too much data to be a payment." };

  if (/^web\+stellar:pay\?/i.test(text)) return { kind: "pay-request", uri: text };
  if (/^web\+stellar:tx\?/i.test(text)) {
    return { kind: "invalid", reason: "This QR code asks you to sign a transaction, not to send a payment. Open it from the Pending page instead." };
  }

  // Some wallets prefix the address with a scheme ("stellar:G...").
  const candidate = text.replace(/^stellar:/i, "");
  const kind = classifyRecipient(candidate);
  if (kind === "account" || kind === "muxed") return { kind: "recipient", to: candidate };
  if (kind === "federation") return { kind: "recipient", to: candidate.toLowerCase() };
  if (kind === "contract") return { kind: "invalid", reason: "Contract (C...) addresses can't receive classic payments." };
  return { kind: "invalid", reason: "This QR code doesn't contain a Stellar address or payment request." };
}

/** /pay link for a scanned SEP-7 request. */
export function payRequestHref(uri: string): string {
  return `/pay?${new URLSearchParams({ uri }).toString()}`;
}
