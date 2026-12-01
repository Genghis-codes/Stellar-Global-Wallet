import { describe, expect, it } from "vitest";
import { MAX_SCAN_LENGTH, parseScan, payRequestHref } from "./scan";

const G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const M = "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAGZFQ";
const C = "CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE";

describe("parseScan", () => {
  it("reads bare and stellar:-prefixed addresses", () => {
    expect(parseScan(`  ${G}\n`)).toEqual({ kind: "recipient", to: G });
    expect(parseScan(`stellar:${G}`)).toEqual({ kind: "recipient", to: G });
    expect(parseScan(M)).toEqual({ kind: "recipient", to: M });
    expect(parseScan("Bob*Example.com")).toEqual({ kind: "recipient", to: "bob*example.com" });
  });

  it("sends SEP-7 pay requests to the pay page", () => {
    const uri = `web+stellar:pay?destination=${G}&amount=5`;
    expect(parseScan(uri)).toEqual({ kind: "pay-request", uri });
    expect(payRequestHref(uri)).toBe(`/pay?uri=${encodeURIComponent(uri).replace(/%20/g, "+")}`);
  });

  it("rejects everything else with a reason", () => {
    expect(parseScan("")).toMatchObject({ kind: "invalid", reason: /empty/ });
    expect(parseScan("web+stellar:tx?xdr=AAAA")).toMatchObject({ kind: "invalid", reason: /sign a transaction/ });
    expect(parseScan(C)).toMatchObject({ kind: "invalid", reason: /Contract/ });
    expect(parseScan("https://example.com")).toMatchObject({ kind: "invalid", reason: /doesn't contain/ });
    expect(parseScan("x".repeat(MAX_SCAN_LENGTH + 1))).toMatchObject({ kind: "invalid", reason: /too much/ });
  });
});
