import * as StellarSdk from "@stellar/stellar-sdk";
import { isValidAccountId } from "./historyQuery";
import { isValidIssuedAsset } from "./stellarAsset";

/**
 * Validators shared by the unsigned-XDR build endpoints. Addresses are
 * checksum-validated (unlike `isGAddress`, which only checks prefix and
 * length), so a mistyped address is a 400 at the edge instead of an SDK
 * exception while building.
 */

/** A payment destination: a G... account or a muxed M... address. */
export function isValidDestination(value: unknown): boolean {
  return (
    isValidAccountId(value) ||
    (typeof value === "string" && StellarSdk.StrKey.isValidMed25519PublicKey(value))
  );
}

export const destinationOrMuxedMessage =
  "Invalid destination: must be a G... account or a muxed M... address.";

/** `XLM`, `native` or `CODE:ISSUER` — the same spellings `/send` accepts. */
export function isValidAssetParam(value: unknown): boolean {
  return value === "XLM" || value === "native" || isValidIssuedAsset(value);
}

export const assetParamMessage = 'asset must be "XLM", "native" or CODE:ISSUER';

/**
 * A claimable balance id: the 72-character hex encoding of a
 * `ClaimableBalanceId` (a 4-byte union discriminant followed by a 32-byte
 * hash). Accepts an optional `0x` prefix and is case-insensitive.
 */
export function isValidClaimableBalanceId(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const hex = value.startsWith("0x") || value.startsWith("0X") ? value.slice(2) : value;
  return /^[0-9a-fA-F]{72}$/.test(hex);
}

export const claimableBalanceIdMessage =
  "Invalid balanceId: must be a 72-character hex claimable balance id.";

export const assetListMessage =
  'assets must be a list of "XLM", "native" or CODE:ISSUER values';
