import { isValidMemoText, memoTextMessage } from "@globe-wallet/sdk";
import { isGAddress } from "../../utils/stellarAddress";

const SEP7_PAY_PREFIX = "web+stellar:pay?";

export interface Sep7PayFields {
  destination: string;
  amount?: string;
  asset_code?: string;
  asset_issuer?: string;
  memo?: string;
  memo_type?: string;
  origin_domain?: string;
  signature?: string;
}

export function buildSep7PayUri(fields: Sep7PayFields): string {
  const params = new URLSearchParams();
  params.set("destination", fields.destination);
  if (fields.amount !== undefined) params.set("amount", fields.amount);
  if (fields.asset_code !== undefined) params.set("asset_code", fields.asset_code);
  if (fields.asset_issuer !== undefined) params.set("asset_issuer", fields.asset_issuer);
  if (fields.memo !== undefined) {
    params.set("memo", fields.memo);
    params.set("memo_type", fields.memo_type ?? "MEMO_TEXT");
  }
  if (fields.origin_domain !== undefined) params.set("origin_domain", fields.origin_domain);
  if (fields.signature !== undefined) params.set("signature", fields.signature);
  return SEP7_PAY_PREFIX + params.toString();
}

export function parseSep7PayUri(uri: string): { fields: Sep7PayFields; warnings: string[] } {
  const warnings: string[] = [];
  if (!uri.startsWith(SEP7_PAY_PREFIX)) {
    throw new Error("URI must start with web+stellar:pay?");
  }
  const query = uri.slice(SEP7_PAY_PREFIX.length);
  const params = new URLSearchParams(query);
  const fields: Sep7PayFields = { destination: params.get("destination") ?? "" };
  const amount = params.get("amount");
  if (amount !== null) fields.amount = amount;
  const assetCode = params.get("asset_code");
  if (assetCode !== null) fields.asset_code = assetCode;
  const assetIssuer = params.get("asset_issuer");
  if (assetIssuer !== null) fields.asset_issuer = assetIssuer;
  const memo = params.get("memo");
  if (memo !== null) fields.memo = memo;
  const memoType = params.get("memo_type");
  if (memoType !== null) fields.memo_type = memoType;
  const originDomain = params.get("origin_domain");
  if (originDomain !== null) fields.origin_domain = originDomain;
  const signature = params.get("signature");
  if (signature !== null) fields.signature = signature;

  if (!fields.destination) {
    warnings.push("Missing destination");
  } else if (!isGAddress(fields.destination)) {
    warnings.push("Destination is not a valid Stellar address");
  }
  if (fields.amount !== undefined && !/^\d+(\.\d{1,7})?$/.test(fields.amount)) {
    warnings.push("Amount must be a decimal string with at most 7 decimal places");
  }
  if (fields.asset_code !== undefined && fields.asset_code !== "XLM" && !fields.asset_issuer) {
    warnings.push("asset_issuer is required for non-native assets");
  }
  if (fields.asset_issuer !== undefined && !isGAddress(fields.asset_issuer)) {
    warnings.push("asset_issuer is not a valid Stellar address");
  }
  if (fields.memo !== undefined && !isValidMemoText(fields.memo)) {
    warnings.push(memoTextMessage);
  }
  return { fields, warnings };
}
