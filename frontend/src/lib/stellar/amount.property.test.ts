import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  addAmounts,
  compareAmounts,
  fromStroops,
  isValidAmount,
  MAX_AMOUNT,
  subtractAmounts,
  toStroops,
} from "./amount";

// Deterministic PRNG (mulberry32): a failing case is always reproducible from
// the seed printed in the assertion message.
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MAX_STROOPS = 9_223_372_036_854_775_807n; // int64, == toStroops(MAX_AMOUNT)

function randomStroops(next: () => number, max: bigint): bigint {
  const hi = BigInt(Math.floor(next() * 0x1_0000_0000));
  const lo = BigInt(Math.floor(next() * 0x1_0000_0000));
  return ((hi << 32n) | lo) % (max + 1n);
}

function canonical(amount: string): string {
  return fromStroops(toStroops(amount));
}

const SAMPLES = 500;

describe("amount modules do no floating-point math", () => {
  const modules = [
    { label: "lib/stellar/amount.ts", path: "src/lib/stellar/amount.ts" },
    { label: "lib/currency.ts", path: "src/lib/currency.ts" },
  ];

  it.each(modules)("$label contains no Number/parseFloat/parseInt/Math rounding conversion", ({ path }) => {
    const source = readFileSync(resolve(process.cwd(), path), "utf8");
    // Strip comments so prose like "no Number() here" cannot trip or hide the guard.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\bNumber\s*\(/);
    expect(code).not.toMatch(/\bparseFloat\s*\(/);
    expect(code).not.toMatch(/\bparseInt\s*\(/);
    expect(code).not.toMatch(/\bMath\.(round|floor|ceil|trunc)\s*\(/);
  });
});

describe("amount property tests: exact integer arithmetic", () => {
  it("0.1 + 0.2 style cases are exact", () => {
    // What IEEE-754 doubles would get wrong: 0.1 + 0.2 === 0.30000000000000004.
    expect(addAmounts("0.1", "0.2")).toBe("0.3");
    expect(addAmounts("0.1", "0.7")).toBe("0.8");
    expect(addAmounts("1.005", "2.005")).toBe("3.01");
    expect(subtractAmounts("0.3", "0.1")).toBe("0.2");
    expect(addAmounts("922337203685.4775806", "0.0000001")).toBe(MAX_AMOUNT);
  });

  it("stays exact past Number.MAX_SAFE_INTEGER and at 7 decimals", () => {
    // Number("90071992547409.93") cannot be represented exactly; BigInt can.
    expect(toStroops("90071992547409.93")).toBe(900_719_925_474_099_300_000n);
    expect(toStroops("0.0000001")).toBe(1n);
    expect(toStroops(MAX_AMOUNT)).toBe(MAX_STROOPS);
    expect(isValidAmount(MAX_AMOUNT)).toBe(true);
    expect(isValidAmount("922337203685.4775808")).toBe(false);
  });

  it("every random stroop amount round-trips through fromStroops/toStroops", () => {
    const next = prng(0x5eed_0459);
    for (let i = 0; i < SAMPLES; i++) {
      const stroops = randomStroops(next, MAX_STROOPS);
      const decimal = fromStroops(stroops);
      expect(toStroops(decimal), `sample ${i}: ${decimal}`).toBe(stroops);
      expect(isValidAmount(decimal), `sample ${i}: ${decimal}`).toBe(true);
      // fromStroops never emits more than 7 fractional digits nor an exponent.
      expect(decimal).toMatch(/^\d+(\.\d{1,7})?$/);
    }
  });

  it("every random valid amount string keeps its value after a round-trip", () => {
    const next = prng(0x0a11_0459);
    for (let i = 0; i < SAMPLES; i++) {
      const whole = Math.floor(next() * 1_000_000_000);
      const fracLen = 1 + Math.floor(next() * 7);
      const frac = String(Math.floor(next() * 10 ** fracLen)).padStart(fracLen, "0");
      const amount = `${whole}.${frac}`;
      expect(toStroops(fromStroops(toStroops(amount))), `sample ${i}: ${amount}`).toBe(toStroops(amount));
    }
  });

  it("add/subtract/compare agree with exact bigint arithmetic for random pairs", () => {
    const next = prng(0xbeef_0459);
    const maxPair = 10n ** 18n; // sums stay far below int64 max
    for (let i = 0; i < SAMPLES; i++) {
      const a = fromStroops(randomStroops(next, maxPair));
      const b = fromStroops(randomStroops(next, maxPair));
      const sum = toStroops(a) + toStroops(b);
      expect(addAmounts(a, b), `add ${a} + ${b}`).toBe(fromStroops(sum));
      expect(addAmounts(b, a), `commutative ${a} + ${b}`).toBe(fromStroops(sum));
      expect(subtractAmounts(fromStroops(sum), b), `subtract ${a} + ${b}`).toBe(canonical(a));
      const sa = toStroops(a);
      const sb = toStroops(b);
      expect(compareAmounts(a, b), `compare ${a} vs ${b}`).toBe(sa === sb ? 0 : sa < sb ? -1 : 1);
      expect(compareAmounts(a, a), `reflexive ${a}`).toBe(0);
    }
  });
});
