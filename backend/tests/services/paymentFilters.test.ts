import { matchesPaymentFilters, paymentDirection, scanPayments } from "../../src/services/paymentFilters";
import { parsePaymentFilters } from "../../src/validation/historyQuery";

const ME = "GME";
const ISSUER = "GCFKXILOA7TLL35W4NFSVB52RLAF35BXQ2NO5UJFZFBJUEKGZU64EPFF";

function pay(i: number, over: Record<string, unknown> = {}) {
  return {
    type: "payment",
    createdAt: new Date(Date.UTC(2026, 0, 31 - i)).toISOString(),
    from: i % 2 ? ME : "GOTHER",
    to: i % 2 ? "GOTHER" : ME,
    assetType: i % 3 === 0 ? "native" : "credit_alphanum4",
    assetCode: i % 3 === 0 ? undefined : "USDC",
    assetIssuer: i % 3 === 0 ? undefined : ISSUER,
    pagingToken: String(1000 - i),
    ...over,
  };
}

describe("payment filters", () => {
  it("derives direction relative to the account", () => {
    expect(paymentDirection({ from: "GX", to: ME }, ME)).toBe("in");
    expect(paymentDirection({ from: ME, to: "GX" }, ME)).toBe("out");
    expect(paymentDirection({ from: ME, to: ME }, ME)).toBe("self");
  });

  it("matches type, asset, direction and date range", () => {
    const f = parsePaymentFilters({ type: "payment", asset: `USDC:${ISSUER}`, direction: "in" });
    expect(matchesPaymentFilters(pay(2), ME, f)).toBe(true);
    expect(matchesPaymentFilters(pay(1), ME, f)).toBe(false); // out
    expect(matchesPaymentFilters(pay(0), ME, f)).toBe(false); // XLM
    expect(matchesPaymentFilters(pay(2, { type: "create_account" }), ME, f)).toBe(false);
    expect(matchesPaymentFilters(pay(0), ME, parsePaymentFilters({ asset: "XLM" }))).toBe(true);
    expect(matchesPaymentFilters(pay(2), ME, parsePaymentFilters({ asset: "usdc" }))).toBe(true);
    const range = parsePaymentFilters({ since: "2026-01-20T00:00:00Z", until: "2026-01-25T00:00:00Z" });
    expect(matchesPaymentFilters(pay(8), ME, range)).toBe(true); // Jan 23
    expect(matchesPaymentFilters(pay(5), ME, range)).toBe(false); // Jan 26
  });

  it("matches a path payment by the asset the sender spent", () => {
    const item = pay(0, { sourceAssetType: "credit_alphanum4", sourceAssetCode: "EURC", sourceAssetIssuer: ISSUER });
    expect(matchesPaymentFilters(item, ME, parsePaymentFilters({ asset: "EURC" }))).toBe(true);
  });

  it("scans pages until enough matches are found and resumes exactly", async () => {
    const all = Array.from({ length: 30 }, (_, i) => pay(i));
    const fetchPage = jest.fn(async (cursor: string | undefined, size: number) => {
      const start = cursor ? all.findIndex((p) => p.pagingToken === cursor) + 1 : 0;
      return all.slice(start, start + size);
    });
    const filters = parsePaymentFilters({ direction: "in" });
    const first = await scanPayments(fetchPage, { account: ME, limit: 3, filters, scanCap: 1000, pageSize: 4 });
    expect(first.items.map((p) => p.pagingToken)).toEqual(["1000", "998", "996"]);
    expect(first.hasMore).toBe(true);
    const second = await scanPayments(fetchPage, {
      account: ME,
      limit: 3,
      cursor: first.next,
      filters,
      scanCap: 1000,
      pageSize: 4,
    });
    expect(second.items.map((p) => p.pagingToken)).toEqual(["994", "992", "990"]);
  });

  it("stops at since and at the scan cap", async () => {
    const all = Array.from({ length: 30 }, (_, i) => pay(i));
    const fetchPage = async (cursor: string | undefined, size: number) => {
      const start = cursor ? all.findIndex((p) => p.pagingToken === cursor) + 1 : 0;
      return all.slice(start, start + size);
    };
    const past = await scanPayments(fetchPage, {
      account: ME,
      limit: 50,
      filters: parsePaymentFilters({ since: "2026-01-28T00:00:00Z" }),
      scanCap: 1000,
    });
    expect(past.items).toHaveLength(4);
    expect(past.hasMore).toBe(false);

    const capped = await scanPayments(fetchPage, {
      account: ME,
      limit: 50,
      filters: parsePaymentFilters({ asset: "EURC" }),
      scanCap: 10,
    });
    expect(capped).toMatchObject({ items: [], hasMore: true, scanCapped: true, next: "991" });
  });
});
