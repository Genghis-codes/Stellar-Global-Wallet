import { Keypair } from "@stellar/stellar-sdk";
import { isAccountId, isMuxedAddress } from "@/lib/stellar/address";
import { memoTypeFromSep7, validateMemo } from "@/lib/stellar/memo";
import { classifyRecipient } from "@/lib/stellar/recipient";

/**
 * Turn the text of a scanned QR code into something the send flow can use,
 * and provide strict SEP-7 (`web+stellar:pay?...` / `web+stellar:tx?...`)
 * parsing and Ed25519 `origin_domain` signature verification.
 */
export type ScanResult =
  | { kind: "recipient"; to: string }
  | { kind: "pay-request"; uri: string }
  | { kind: "invalid"; reason: string };

export type Sep7Operation = "pay" | "tx";

export interface Sep7PayRequest {
  operation: "pay";
  uri: string;
  destination?: string;
  amount?: string;
  asset_code?: string;
  asset_issuer?: string;
  memo?: string;
  memo_type?: string;
  msg?: string;
  callback?: string;
  network_passphrase?: string;
  origin_domain?: string;
  signature?: string;
  warnings: string[];
}

export interface Sep7TxRequest {
  operation: "tx";
  uri: string;
  xdr: string;
  replace?: string;
  callback?: string;
  pubkey?: string;
  chain?: string;
  msg?: string;
  network_passphrase?: string;
  origin_domain?: string;
  signature?: string;
  warnings: string[];
}

export type Sep7Request = Sep7PayRequest | Sep7TxRequest;

export type Sep7ParseResult =
  | { ok: true; request: Sep7Request }
  | { ok: false; reason: string };

export type Sep7SignatureResult =
  | { valid: true; operation: Sep7Operation; originDomain: string; signingKey: string; request: Sep7Request }
  | { valid: false; reason: string };

export interface VerifyOriginOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Longest QR payload accepted (a SEP-7 URI with every field is well under this). */
export const MAX_SCAN_LENGTH = 2048;

const SEP7_PREFIX = "web+stellar:";
const SEP7_SIGNATURE_PREFIX = "stellar.sep.7 - URI Scheme";
const SEP7_ENVELOPE_BYTES = 36;
const SEP7_ENVELOPE_TAG = 0x04;
const ED25519_SIGNATURE_LENGTH = 64;
const DEFAULT_FETCH_TIMEOUT_MS = 5_000;
const VALID_MEMO_TYPES = new Set(["MEMO_TEXT", "MEMO_ID", "MEMO_HASH", "MEMO_RETURN"]);
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const CONTROL_OR_SPACE_RE = /[\u0000-\u0020\u007f]/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const AMOUNT_RE = /^\d+(\.\d{1,7})?$/;
const ASSET_CODE_RE = /^[A-Za-z0-9]{1,12}$/;

/** Strict bare domain hostname check (no scheme, path, port, userinfo, or whitespace). */
export function isValidOriginDomain(domain: string): boolean {
  if (!domain || domain.length > 253) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  if (!labels.every((label) => DOMAIN_LABEL_RE.test(label))) return false;
  const tld = labels[labels.length - 1] ?? "";
  return /^[a-z]{2,}$/i.test(tld);
}

/** SEP-7 callbacks must be `url:https://...` to prevent javascript:/http: abuse. */
export function isValidCallbackUrl(callback: string): boolean {
  if (!callback.startsWith("url:")) return false;
  try {
    const parsed = new URL(callback.slice(4));
    return parsed.protocol === "https:" && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/** Decode standard base64 strictly, returning null for invalid syntax or padding. */
function decodeStrictBase64(value: string): Uint8Array | null {
  if (!value || !BASE64_RE.test(value)) return null;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

interface RawQueryEntry {
  key: string;
  value: string;
  rawPair: string;
}

/**
 * Parse raw query pairs without coercing literal `+` to spaces (unlike
 * `URLSearchParams`), while rejecting malformed percent-encoding and
 * duplicate keys.
 */
function parseRawQuery(query: string): { ok: true; entries: RawQueryEntry[]; map: Map<string, string> } | { ok: false; reason: string } {
  if (!query) return { ok: true, entries: [], map: new Map() };
  const entries: RawQueryEntry[] = [];
  const map = new Map<string, string>();
  for (const rawPair of query.split("&")) {
    if (!rawPair) return { ok: false, reason: "The SEP-7 URI contains an empty query parameter." };
    const eqIndex = rawPair.indexOf("=");
    if (eqIndex <= 0) return { ok: false, reason: "The SEP-7 URI contains a malformed query parameter." };
    const rawKey = rawPair.slice(0, eqIndex);
    const rawVal = rawPair.slice(eqIndex + 1);
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey);
      value = decodeURIComponent(rawVal);
    } catch {
      return { ok: false, reason: "The SEP-7 URI contains invalid percent-encoding." };
    }
    if (map.has(key)) {
      return { ok: false, reason: `Duplicate parameter "${key}" in SEP-7 URI.` };
    }
    map.set(key, value);
    entries.push({ key, value, rawPair });
  }
  return { ok: true, entries, map };
}

function validateCommonSecurityFields(
  map: Map<string, string>,
  warnings: string[],
): string | null {
  const originDomain = map.get("origin_domain");
  const signature = map.get("signature");
  const callback = map.get("callback");

  if (callback !== undefined && !isValidCallbackUrl(callback)) {
    return "SEP-7 callback must be a valid url:https:// URL.";
  }
  if (originDomain !== undefined && !isValidOriginDomain(originDomain)) {
    return "Invalid origin_domain in SEP-7 URI.";
  }
  if (signature !== undefined) {
    if (originDomain === undefined) {
      return "SEP-7 URI includes a signature without origin_domain.";
    }
    const sigBytes = decodeStrictBase64(signature);
    if (!sigBytes || sigBytes.length !== ED25519_SIGNATURE_LENGTH) {
      return "Invalid base64 signature in SEP-7 URI.";
    }
  } else if (originDomain !== undefined) {
    warnings.push("origin_domain is present without a signature; sender identity cannot be verified.");
  }
  return null;
}

/**
 * Parse and validate a SEP-7 `web+stellar:pay?...` or `web+stellar:tx?...` URI.
 * Rejects malformed syntax, duplicate parameters, invalid addresses/amounts,
 * unsafe callbacks, and malformed signature fields.
 */
export function parseSep7Uri(raw: string): Sep7ParseResult {
  const text = raw.trim();
  if (!text) return { ok: false, reason: "The QR code is empty." };
  if (text.length > MAX_SCAN_LENGTH) {
    return { ok: false, reason: "The QR code holds too much data to be a payment." };
  }
  if (CONTROL_OR_SPACE_RE.test(text)) {
    return { ok: false, reason: "The SEP-7 URI contains invalid whitespace or control characters." };
  }
  if (!text.toLowerCase().startsWith(SEP7_PREFIX)) {
    return { ok: false, reason: "URI must start with web+stellar:." };
  }

  const rest = text.slice(SEP7_PREFIX.length);
  const queryStart = rest.indexOf("?");
  if (queryStart === -1) {
    return { ok: false, reason: "SEP-7 URI is missing query parameters." };
  }

  const operation = rest.slice(0, queryStart).toLowerCase();
  if (operation !== "pay" && operation !== "tx") {
    return { ok: false, reason: `Unsupported SEP-7 operation "${operation}".` };
  }

  const parsedQuery = parseRawQuery(rest.slice(queryStart + 1));
  if (!parsedQuery.ok) return parsedQuery;
  const { map } = parsedQuery;
  const warnings: string[] = [];

  const commonError = validateCommonSecurityFields(map, warnings);
  if (commonError) return { ok: false, reason: commonError };

  if (operation === "pay") {
    const destination = map.get("destination");
    const amount = map.get("amount");
    const assetCode = map.get("asset_code");
    const assetIssuer = map.get("asset_issuer");
    const memo = map.get("memo");
    const memoType = map.get("memo_type");

    if (destination !== undefined && !isAccountId(destination) && !isMuxedAddress(destination)) {
      return { ok: false, reason: "Destination is not a valid Stellar address." };
    }
    if (amount !== undefined && (!AMOUNT_RE.test(amount) || !/[1-9]/.test(amount))) {
      return { ok: false, reason: "Amount must be a positive decimal string with at most 7 decimal places." };
    }
    if (assetCode !== undefined && !ASSET_CODE_RE.test(assetCode)) {
      return { ok: false, reason: "Invalid asset_code in SEP-7 URI." };
    }
    if (assetCode !== undefined && assetCode !== "XLM" && assetIssuer === undefined) {
      return { ok: false, reason: "asset_issuer is required for non-native assets." };
    }
    if (assetIssuer !== undefined && !isAccountId(assetIssuer)) {
      return { ok: false, reason: "asset_issuer is not a valid Stellar address." };
    }
    if (memoType !== undefined && !VALID_MEMO_TYPES.has(memoType.toUpperCase())) {
      return { ok: false, reason: "Invalid memo_type in SEP-7 URI." };
    }
    if (memo !== undefined) {
      const memoError = validateMemo(memoTypeFromSep7(memoType), memo);
      if (memoError) return { ok: false, reason: memoError };
    }

    const request: Sep7PayRequest = {
      operation: "pay",
      uri: text,
      ...(destination !== undefined ? { destination } : {}),
      ...(amount !== undefined ? { amount } : {}),
      ...(assetCode !== undefined ? { asset_code: assetCode } : {}),
      ...(assetIssuer !== undefined ? { asset_issuer: assetIssuer } : {}),
      ...(memo !== undefined ? { memo } : {}),
      ...(memoType !== undefined ? { memo_type: memoType } : {}),
      ...(map.has("msg") ? { msg: map.get("msg") } : {}),
      ...(map.has("callback") ? { callback: map.get("callback") } : {}),
      ...(map.has("network_passphrase") ? { network_passphrase: map.get("network_passphrase") } : {}),
      ...(map.has("origin_domain") ? { origin_domain: map.get("origin_domain") } : {}),
      ...(map.has("signature") ? { signature: map.get("signature") } : {}),
      warnings,
    };
    return { ok: true, request };
  }

  const xdr = map.get("xdr");
  if (!xdr || !decodeStrictBase64(xdr)) {
    return { ok: false, reason: "SEP-7 tx URI requires a valid base64 xdr parameter." };
  }
  const pubkey = map.get("pubkey");
  if (pubkey !== undefined && !isAccountId(pubkey)) {
    return { ok: false, reason: "pubkey is not a valid Stellar address." };
  }

  const request: Sep7TxRequest = {
    operation: "tx",
    uri: text,
    xdr,
    ...(map.has("replace") ? { replace: map.get("replace") } : {}),
    ...(map.has("callback") ? { callback: map.get("callback") } : {}),
    ...(pubkey !== undefined ? { pubkey } : {}),
    ...(map.has("chain") ? { chain: map.get("chain") } : {}),
    ...(map.has("msg") ? { msg: map.get("msg") } : {}),
    ...(map.has("network_passphrase") ? { network_passphrase: map.get("network_passphrase") } : {}),
    ...(map.has("origin_domain") ? { origin_domain: map.get("origin_domain") } : {}),
    ...(map.has("signature") ? { signature: map.get("signature") } : {}),
    warnings,
  };
  return { ok: true, request };
}

/**
 * Build the exact SEP-7 canonical signing payload:
 *   35 zero bytes + 0x04 + "stellar.sep.7 - URI Scheme" + unsigned URI
 * Preserves the exact order and encoding of all non-`signature` parameters.
 */
export function buildSep7SignaturePayload(uri: string): Uint8Array {
  const text = uri.trim();
  const queryStart = text.indexOf("?");
  if (queryStart === -1 || !text.toLowerCase().startsWith(SEP7_PREFIX)) {
    throw new Error("Invalid SEP-7 URI.");
  }
  const prefix = text.slice(0, queryStart);
  const parsedQuery = parseRawQuery(text.slice(queryStart + 1));
  if (!parsedQuery.ok) {
    throw new Error(parsedQuery.reason);
  }
  const unsignedQuery = parsedQuery.entries
    .filter((entry) => entry.key !== "signature")
    .map((entry) => entry.rawPair)
    .join("&");
  const unsignedUri = `${prefix}?${unsignedQuery}`;

  const encoder = new TextEncoder();
  const sepPrefixBytes = encoder.encode(SEP7_SIGNATURE_PREFIX);
  const uriBytes = encoder.encode(unsignedUri);
  const payload = new Uint8Array(SEP7_ENVELOPE_BYTES + sepPrefixBytes.length + uriBytes.length);
  payload[SEP7_ENVELOPE_BYTES - 1] = SEP7_ENVELOPE_TAG;
  payload.set(sepPrefixBytes, SEP7_ENVELOPE_BYTES);
  payload.set(uriBytes, SEP7_ENVELOPE_BYTES + sepPrefixBytes.length);
  return payload;
}

/**
 * Verify a SEP-7 URI's Ed25519 signature against the domain's
 * `URI_REQUEST_SIGNING_KEY` (G...). Fails closed on any missing, malformed,
 * or tampered field.
 */
export function verifySep7Signature(uri: string, signingKey: string): Sep7SignatureResult {
  const parsed = parseSep7Uri(uri);
  if (!parsed.ok) return { valid: false, reason: parsed.reason };

  const { request } = parsed;
  if (!request.origin_domain) {
    return { valid: false, reason: "SEP-7 URI is missing origin_domain." };
  }
  if (!request.signature) {
    return { valid: false, reason: "SEP-7 URI is missing signature." };
  }
  if (!isAccountId(signingKey)) {
    return { valid: false, reason: "Invalid URI_REQUEST_SIGNING_KEY." };
  }

  const signatureBytes = decodeStrictBase64(request.signature);
  if (!signatureBytes || signatureBytes.length !== ED25519_SIGNATURE_LENGTH) {
    return { valid: false, reason: "Invalid base64 signature in SEP-7 URI." };
  }

  try {
    const payload = buildSep7SignaturePayload(request.uri);
    const keypair = Keypair.fromPublicKey(signingKey);
    const verified = keypair.verify(Buffer.from(payload), Buffer.from(signatureBytes));
    if (!verified) {
      return { valid: false, reason: "SEP-7 signature verification failed (URI may have been tampered with)." };
    }
    return {
      valid: true,
      operation: request.operation,
      originDomain: request.origin_domain,
      signingKey,
      request,
    };
  } catch {
    return { valid: false, reason: "SEP-7 signature verification failed." };
  }
}

/**
 * Extract the top-level `URI_REQUEST_SIGNING_KEY` from a `stellar.toml` body.
 * Stops at the first TOML section header so nested tables cannot shadow it.
 */
export function extractUriRequestSigningKey(toml: string): string | null {
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) break;
    const match = /^URI_REQUEST_SIGNING_KEY\s*=\s*(?:"([^"]+)"|'([^']+)')\s*(?:#.*)?$/.exec(line);
    if (!match) continue;
    const candidate = (match[1] ?? match[2] ?? "").trim();
    return isAccountId(candidate) ? candidate : null;
  }
  return null;
}

/**
 * Fetch `https://<origin_domain>/.well-known/stellar.toml` and verify the
 * SEP-7 URI signature against its `URI_REQUEST_SIGNING_KEY`.
 */
export async function verifySep7OriginDomain(
  uri: string,
  options: VerifyOriginOptions = {},
): Promise<Sep7SignatureResult> {
  const parsed = parseSep7Uri(uri);
  if (!parsed.ok) return { valid: false, reason: parsed.reason };

  const { origin_domain: originDomain, signature } = parsed.request;
  if (!originDomain) {
    return { valid: false, reason: "SEP-7 URI is missing origin_domain." };
  }
  if (!signature) {
    return { valid: false, reason: "SEP-7 URI is missing signature." };
  }

  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `https://${originDomain}/.well-known/stellar.toml`;
    const response = await doFetch(url, {
      method: "GET",
      headers: { Accept: "text/plain" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      return { valid: false, reason: `Failed to fetch stellar.toml from ${originDomain} (HTTP ${response.status}).` };
    }
    const toml = await response.text();
    const signingKey = extractUriRequestSigningKey(toml);
    if (!signingKey) {
      return { valid: false, reason: `${originDomain} does not publish a valid URI_REQUEST_SIGNING_KEY.` };
    }
    return verifySep7Signature(uri, signingKey);
  } catch (error) {
    if (controller.signal.aborted) {
      return { valid: false, reason: `Timed out fetching stellar.toml from ${originDomain}.` };
    }
    return {
      valid: false,
      reason: error instanceof Error ? `Unable to verify ${originDomain}: ${error.message}` : `Unable to verify ${originDomain}.`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function parseScan(raw: string): ScanResult {
  const text = raw.trim();
  if (!text) return { kind: "invalid", reason: "The QR code is empty." };
  if (text.length > MAX_SCAN_LENGTH) {
    return { kind: "invalid", reason: "The QR code holds too much data to be a payment." };
  }

  if (/^web\+stellar:pay\?/i.test(text)) {
    const parsed = parseSep7Uri(text);
    if (!parsed.ok) return { kind: "invalid", reason: parsed.reason };
    return { kind: "pay-request", uri: text };
  }
  if (/^web\+stellar:tx\?/i.test(text)) {
    return {
      kind: "invalid",
      reason: "This QR code asks you to sign a transaction, not to send a payment. Open it from the Pending page instead.",
    };
  }
  if (/^web\+stellar:/i.test(text)) {
    return { kind: "invalid", reason: "This QR code uses an unsupported SEP-7 operation." };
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
