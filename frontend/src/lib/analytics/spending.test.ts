import { describe, expect, it } from "vitest";
import type { PaymentHistoryItem } from "@/lib/api/endpoints/account";
import { coversRange, monthsBetween, summariseSpending, toFlow } from "./spending";

const ME = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const A = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const B = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";
const USDC = `USDC:${B}`;
const NOW = new Date("2026-06-15T12:00:00Z");

let n = 0;
function p(partial: Partial<PaymentHistoryItem>): PaymentHistoryItem {
  n++;
  return { id: String(n), type: "payment", transactionHash: "h", createdAt: "2026-06-01T00:00:00Z", flags: [], assetType: "native", ...partial };
}

const items = [
  p({ from: ME, to: A, amount: "10.5", createdAt: "2026-06-10T00:00:00Z" }),
  p({ from: A, to: ME, amount: "100", createdAt: "2026-06-02T00:00:00Z" }),
  p({ from: ME, to: B, amount: "0.0000001", createdAt: "2026-05-20T00:00:00Z" }),
  p({ from: ME, to: A, amount: "5", assetType: "credit_alphanum4", assetCode: "USDC", assetIssuer: B, createdAt: "2026-04-01T00:00:00Z" }),
  p({ from: ME, to: ME, amount: "50", createdAt: "2026-06-03T00:00:00Z" }),
  p({ type: "create_account", createdAt: "2026-06-04T00:00:00Z" }),
  p({ from: ME, to: A, amount: "999", createdAt: "2025-01-01T00:00:00Z" }),
];

describe("toFlow", () => {
  it("classifies direction and ignores self payments and missing amounts", () => {
    expect(toFlow(items[0]!, ME)).toMatchObject({ direction: "out", asset: "XLM", stroops: 105_000_000n, counterparty: A });
    expect(toFlow(items[1]!, ME)).toMatchObject({ direction: "in", counterparty: A });
    expect(toFlow(items[3]!, ME)?.asset).toBe(USDC);
    expect(toFlow(items[4]!, ME)).toBeNull();
    expect(toFlow(items[5]!, ME)).toBeNull();
    expect(toFlow(p({ from: A, to: B, amount: "1" }), ME)).toBeNull();
  });
});

describe("summariseSpending", () => {
  it("totals per asset exactly within the range", () => {
    const s = summariseSpending(items, ME, { range: "90d", now: NOW });
    expect(s.totals).toEqual([
      { asset: "XLM", sent: "10.5000001", received: "100", net: "89.4999999", count: 3 },
      { asset: USDC, sent: "5", received: "0", net: "-5", count: 1 },
    ]);
    expect(s.oldest).toBe("2025-01-01T00:00:00Z");
  });

  it("builds a gap-free monthly series and top counterparties for one asset", () => {
    const s = summariseSpending(items, ME, { range: "90d", asset: "XLM", now: NOW });
    expect(s.months.map((m) => m.month)).toEqual(["2026-03", "2026-04", "2026-05", "2026-06"]);
    expect(s.months[3]).toEqual({ month: "2026-06", sent: "10.5", received: "100" });
    expect(s.months[1]).toEqual({ month: "2026-04", sent: "0", received: "0" });
    expect(s.counterparties.map((c) => c.address)).toEqual([A, B]);
    expect(s.counterparties[0]).toMatchObject({ sent: "10.5", received: "100", count: 2 });
    expect(s.count).toBe(3);
  });

  it("covers all history with range=all", () => {
    const s = summariseSpending(items, ME, { range: "all", now: NOW });
    expect(s.totals[0]).toMatchObject({ asset: "XLM", sent: "1009.5000001" });
    expect(s.months[0]!.month).toBe("2025-01");
    expect(s.months.at(-1)!.month).toBe("2026-06");
  });

  it("returns empty series when nothing matches", () => {
    const s = summariseSpending([], ME, { range: "30d", now: NOW });
    expect(s).toMatchObject({ totals: [], months: [], counterparties: [], count: 0, oldest: null });
  });
});

describe("helpers", () => {
  it("lists months across year boundaries", () => {
    expect(monthsBetween("2025-11", "2026-02")).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
  });

  it("knows when loaded history covers a range", () => {
    expect(coversRange({ oldest: "2026-01-01T00:00:00Z" }, "30d", true, NOW)).toBe(true);
    expect(coversRange({ oldest: "2026-06-10T00:00:00Z" }, "30d", true, NOW)).toBe(false);
    expect(coversRange({ oldest: "2026-06-10T00:00:00Z" }, "all", true, NOW)).toBe(false);
    expect(coversRange({ oldest: null }, "all", false, NOW)).toBe(true);
  });
});
