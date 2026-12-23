// @vitest-environment node
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_SCAN_LENGTH,
  buildSep7SignaturePayload,
  extractUriRequestSigningKey,
  isValidCallbackUrl,
  isValidOriginDomain,
  parseScan,
  parseSep7Uri,
  payRequestHref,
  verifySep7OriginDomain,
  verifySep7Signature,
} from "./scan";

const G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const M = "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAGZFQ";
const C = "CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE";
const ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const VALID_XDR = Buffer.from("sample-envelope-bytes").toString("base64");

function signSep7Uri(unsignedUri: string, keypair: Keypair, encode = true): string {
  const payload = buildSep7SignaturePayload(unsignedUri);
  const sig = Buffer.from(keypair.sign(Buffer.from(payload))).toString("base64");
  const param = encode ? encodeURIComponent(sig) : sig;
  return `${unsignedUri}&signature=${param}`;
}

describe("parseScan", () => {
  it("reads bare and stellar:-prefixed addresses", () => {
    expect(parseScan(`  ${G}\n`)).toEqual({ kind: "recipient", to: G });
    expect(parseScan(`stellar:${G}`)).toEqual({ kind: "recipient", to: G });
    expect(parseScan(M)).toEqual({ kind: "recipient", to: M });
    expect(parseScan("Bob*Example.com")).toEqual({ kind: "recipient", to: "bob*example.com" });
  });

  it("sends valid SEP-7 pay requests to the pay page", () => {
    const uri = `web+stellar:pay?destination=${G}&amount=5`;
    expect(parseScan(uri)).toEqual({ kind: "pay-request", uri });
    expect(payRequestHref(uri)).toBe(`/pay?uri=${encodeURIComponent(uri).replace(/%20/g, "+")}`);
  });

  it("rejects malformed pay requests and unsafe payloads", () => {
    expect(parseScan("web+stellar:pay?destination=GBAD")).toMatchObject({ kind: "invalid", reason: /valid Stellar address/ });
    expect(parseScan(`web+stellar:pay?destination=${G}&amount=1&amount=999`)).toMatchObject({
      kind: "invalid",
      reason: /Duplicate parameter/,
    });
    expect(parseScan(`web+stellar:pay?destination=${G}&callback=url:http://evil.test`)).toMatchObject({
      kind: "invalid",
      reason: /https:\/\//,
    });
    expect(parseScan(`web+stellar:pay?destination=${G}&signature=AAAA`)).toMatchObject({
      kind: "invalid",
      reason: /without origin_domain/,
    });
  });

  it("rejects everything else with a reason", () => {
    expect(parseScan("")).toMatchObject({ kind: "invalid", reason: /empty/ });
    expect(parseScan("web+stellar:tx?xdr=AAAA")).toMatchObject({ kind: "invalid", reason: /sign a transaction/ });
    expect(parseScan("web+stellar:swap?amount=1")).toMatchObject({ kind: "invalid", reason: /unsupported/ });
    expect(parseScan(C)).toMatchObject({ kind: "invalid", reason: /Contract/ });
    expect(parseScan("https://example.com")).toMatchObject({ kind: "invalid", reason: /doesn't contain/ });
    expect(parseScan("x".repeat(MAX_SCAN_LENGTH + 1))).toMatchObject({ kind: "invalid", reason: /too much/ });
  });
});

describe("parseSep7Uri", () => {
  it("parses pay URIs with all supported fields", () => {
    const uri =
      `web+stellar:pay?destination=${G}&amount=12.5000000&asset_code=USDC&asset_issuer=${ISSUER}` +
      `&memo=12345&memo_type=MEMO_ID&msg=Invoice&callback=url%3Ahttps%3A%2F%2Fmerchant.example%2Fcb` +
      `&origin_domain=merchant.example`;
    const result = parseSep7Uri(uri);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request).toMatchObject({
      operation: "pay",
      destination: G,
      amount: "12.5000000",
      asset_code: "USDC",
      asset_issuer: ISSUER,
      memo: "12345",
      memo_type: "MEMO_ID",
      msg: "Invoice",
      callback: "url:https://merchant.example/cb",
      origin_domain: "merchant.example",
    });
    expect(result.request.warnings).toHaveLength(1);
    expect(result.request.warnings[0]).toMatch(/without a signature/);
  });

  it("parses tx URIs with valid base64 xdr and pubkey", () => {
    const uri = `web+stellar:tx?xdr=${encodeURIComponent(VALID_XDR)}&pubkey=${G}&origin_domain=app.example.com`;
    const result = parseSep7Uri(uri);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request).toMatchObject({
      operation: "tx",
      xdr: VALID_XDR,
      pubkey: G,
      origin_domain: "app.example.com",
    });
  });

  it.each([
    ["missing xdr", "web+stellar:tx?msg=hi", /valid base64 xdr/],
    ["invalid xdr", "web+stellar:tx?xdr=not!base64", /valid base64 xdr/],
    ["invalid pubkey", `web+stellar:tx?xdr=${VALID_XDR}&pubkey=G123`, /pubkey/],
    ["non-positive amount", `web+stellar:pay?destination=${G}&amount=0`, /positive decimal/],
    ["too many decimals", `web+stellar:pay?destination=${G}&amount=1.12345678`, /positive decimal/],
    ["non-native without issuer", `web+stellar:pay?destination=${G}&asset_code=USDC`, /asset_issuer is required/],
    ["invalid asset issuer", `web+stellar:pay?destination=${G}&asset_code=USDC&asset_issuer=GBAD`, /asset_issuer/],
    ["invalid memo_type", `web+stellar:pay?destination=${G}&memo=hi&memo_type=MEMO_BAD`, /memo_type/],
    ["invalid memo id", `web+stellar:pay?destination=${G}&memo=abc&memo_type=MEMO_ID`, /Memo ID/],
    ["invalid origin domain", `web+stellar:pay?destination=${G}&origin_domain=https://evil.com`, /origin_domain/],
    ["duplicate param", `web+stellar:pay?destination=${G}&destination=${ISSUER}`, /Duplicate parameter/],
    ["embedded whitespace", `web+stellar:pay?destination=${G} &amount=1`, /whitespace/],
    ["missing query string", "web+stellar:pay", /missing query/],
    ["bad percent encoding", "web+stellar:pay?msg=%E0%A4%A", /percent-encoding/],
    ["empty param", `web+stellar:pay?destination=${G}&&amount=1`, /empty query/],
    ["javascript callback", `web+stellar:pay?destination=${G}&callback=url:javascript:alert(1)`, /https:\/\//],
  ])("rejects %s", (_name, uri, pattern) => {
    const result = parseSep7Uri(uri);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(pattern);
  });
});

describe("domain and callback validation", () => {
  it("accepts bare hostnames and rejects spoofed formats", () => {
    expect(isValidOriginDomain("merchant.example.com")).toBe(true);
    expect(isValidOriginDomain("example.org")).toBe(true);
    expect(isValidOriginDomain("https://example.com")).toBe(false);
    expect(isValidOriginDomain("example.com/path")).toBe(false);
    expect(isValidOriginDomain("example.com:8443")).toBe(false);
    expect(isValidOriginDomain("localhost")).toBe(false);
    expect(isValidOriginDomain("127.0.0.1")).toBe(false);
  });

  it("allows only url:https:// callbacks", () => {
    expect(isValidCallbackUrl("url:https://wallet.example/callback")).toBe(true);
    expect(isValidCallbackUrl("https://wallet.example/callback")).toBe(false);
    expect(isValidCallbackUrl("url:http://wallet.example/callback")).toBe(false);
    expect(isValidCallbackUrl("url:javascript:alert(1)")).toBe(false);
  });
});

describe("SEP-7 signature verification", () => {
  const signer = Keypair.random();
  const impostor = Keypair.random();

  it("verifies a valid URL-encoded signature for pay and tx URIs", () => {
    const payUri = signSep7Uri(
      `web+stellar:pay?destination=${G}&amount=10&origin_domain=merchant.example`,
      signer,
      true,
    );
    const payResult = verifySep7Signature(payUri, signer.publicKey());
    expect(payResult.valid).toBe(true);
    if (payResult.valid) {
      expect(payResult.operation).toBe("pay");
      expect(payResult.originDomain).toBe("merchant.example");
      expect(payResult.signingKey).toBe(signer.publicKey());
    }

    const txUri = signSep7Uri(
      `web+stellar:tx?xdr=${encodeURIComponent(VALID_XDR)}&origin_domain=app.example.com`,
      signer,
      false,
    );
    const txResult = verifySep7Signature(txUri, signer.publicKey());
    expect(txResult.valid).toBe(true);
    if (txResult.valid) expect(txResult.operation).toBe("tx");
  });

  it("uses the exact SEP-7 envelope prefix and domain separation string", () => {
    const unsigned = `web+stellar:pay?destination=${G}&amount=1&origin_domain=merchant.example`;
    const payload = buildSep7SignaturePayload(`${unsigned}&signature=${encodeURIComponent("A".repeat(88))}`);
    expect(Array.from(payload.slice(0, 35))).toEqual(new Array(35).fill(0));
    expect(payload[35]).toBe(0x04);
    expect(new TextDecoder().decode(payload.slice(36))).toBe(`stellar.sep.7 - URI Scheme${unsigned}`);
  });

  it("rejects tampered URIs, wrong signing keys, and missing fields", () => {
    const signed = signSep7Uri(
      `web+stellar:pay?destination=${G}&amount=10&origin_domain=merchant.example`,
      signer,
    );
    const tamperedAmount = signed.replace("amount=10", "amount=1000");
    expect(verifySep7Signature(tamperedAmount, signer.publicKey())).toMatchObject({
      valid: false,
      reason: /verification failed/,
    });

    const tamperedDest = signed.replace(`destination=${G}`, `destination=${ISSUER}`);
    expect(verifySep7Signature(tamperedDest, signer.publicKey())).toMatchObject({ valid: false });

    const wrongKey = verifySep7Signature(signed, impostor.publicKey());
    expect(wrongKey).toMatchObject({ valid: false, reason: /verification failed/ });

    expect(verifySep7Signature(signed, "NOT_A_KEY")).toMatchObject({
      valid: false,
      reason: /URI_REQUEST_SIGNING_KEY/,
    });

    expect(verifySep7Signature(`web+stellar:pay?destination=${G}&amount=10`, signer.publicKey())).toMatchObject({
      valid: false,
      reason: /missing origin_domain/,
    });

    expect(
      verifySep7Signature(`web+stellar:pay?destination=${G}&origin_domain=merchant.example`, signer.publicKey()),
    ).toMatchObject({
      valid: false,
      reason: /missing signature/,
    });
  });
});

describe("extractUriRequestSigningKey & verifySep7OriginDomain", () => {
  const signer = Keypair.random();

  it("reads only the top-level URI_REQUEST_SIGNING_KEY from stellar.toml", () => {
    const validToml = `# comment\nNETWORK_PASSPHRASE="Test SDF"\nURI_REQUEST_SIGNING_KEY = "${signer.publicKey()}" # key\n[DOCUMENTATION]\nORG_NAME="Example"`;
    expect(extractUriRequestSigningKey(validToml)).toBe(signer.publicKey());

    const shadowedToml = `[DOCUMENTATION]\nURI_REQUEST_SIGNING_KEY="${signer.publicKey()}"`;
    expect(extractUriRequestSigningKey(shadowedToml)).toBeNull();

    const invalidKeyToml = `URI_REQUEST_SIGNING_KEY="GBAD"`;
    expect(extractUriRequestSigningKey(invalidKeyToml)).toBeNull();
  });

  it("fetches stellar.toml over HTTPS with redirect: error and verifies the URI", async () => {
    const uri = signSep7Uri(
      `web+stellar:pay?destination=${G}&amount=5&origin_domain=merchant.example`,
      signer,
    );
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(`URI_REQUEST_SIGNING_KEY="${signer.publicKey()}"\n`, { status: 200 }),
    );
    const result = await verifySep7OriginDomain(uri, { fetch: mockFetch });
    expect(result.valid).toBe(true);
    expect(mockFetch).toHaveBeenCalledWith(
      "https://merchant.example/.well-known/stellar.toml",
      expect.objectContaining({ method: "GET", redirect: "error" }),
    );
  });

  it("fails closed when stellar.toml fetch fails or omits the signing key", async () => {
    const uri = signSep7Uri(
      `web+stellar:pay?destination=${G}&amount=5&origin_domain=merchant.example`,
      signer,
    );
    const notFound = vi.fn().mockResolvedValue(new Response("Not found", { status: 404 }));
    expect(await verifySep7OriginDomain(uri, { fetch: notFound })).toMatchObject({
      valid: false,
      reason: /HTTP 404/,
    });

    const missingKey = vi.fn().mockResolvedValue(new Response(`ORG_NAME="No Key"`, { status: 200 }));
    expect(await verifySep7OriginDomain(uri, { fetch: missingKey })).toMatchObject({
      valid: false,
      reason: /URI_REQUEST_SIGNING_KEY/,
    });

    const networkError = vi.fn().mockRejectedValue(new TypeError("Network error"));
    expect(await verifySep7OriginDomain(uri, { fetch: networkError })).toMatchObject({
      valid: false,
      reason: /Network error/,
    });
  });
});
