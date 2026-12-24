import { describe, expect, it } from "vitest";
import {
  classifySpendLimitChange,
  parseSpendLimitInput,
  timeUntilEffective,
} from "./spendLimit";


describe("classifySpendLimitChange", () => {
  it("mirrors the contract's decrease/increase rules", () => {
    expect(classifySpendLimitChange(100n, 50n)).toBe("decrease");
    expect(classifySpendLimitChange(0n, 50n)).toBe("decrease"); // unlimited → any cap
    expect(classifySpendLimitChange(100n, 150n)).toBe("increase");
    expect(classifySpendLimitChange(100n, 0n)).toBe("increase"); // cap → unlimited
    expect(classifySpendLimitChange(100n, 100n)).toBe("noop");
    expect(classifySpendLimitChange(0n, 0n)).toBe("noop");
  });
});

describe("parseSpendLimitInput", () => {
  const current = { limit: "1000000000", spent: "300000000" }; // 100 limit, 30 spent

  it("converts a decimal to stroops and classifies it", () => {
    expect(parseSpendLimitInput("250.5", current)).toEqual({
      limit: "250.5",
      stroops: 2_505_000_000n,
      change: "increase",
    });
    expect(parseSpendLimitInput("50", current)).toMatchObject({ change: "decrease" });
  });

  it("rejects zero, junk and too many decimals", () => {
    for (const raw of ["0", "", "abc", "1.12345678", "-5"]) {
      expect(parseSpendLimitInput(raw, current)).toHaveProperty("error");
    }
  });

  it("rejects a lower limit than what was already spent", () => {
    const result = parseSpendLimitInput("20", current);
    expect(result).toHaveProperty("error");
    expect((result as { error: string }).error).toContain("30");
  });

  it("treats removing the limit as an increase", () => {
    expect(parseSpendLimitInput("ignored", current, true)).toEqual({ limit: "0", stroops: 0n, change: "increase" });
  });
});

describe("timeUntilEffective", () => {
  const NOW = new Date("2024-06-15T12:00:00.000Z").getTime();

  it("computes hours, minutes, seconds for a future effectiveAt", () => {
    // 2 h 30 m 45 s ahead
    const effectiveAt = new Date(NOW + (2 * 3600 + 30 * 60 + 45) * 1000).toISOString();
    expect(timeUntilEffective(effectiveAt, NOW)).toEqual({
      ms: (2 * 3600 + 30 * 60 + 45) * 1000,
      hours: 2,
      minutes: 30,
      seconds: 45,
      elapsed: false,
    });
  });

  it("is correct across a day boundary (23 h 59 m 59 s remaining)", () => {
    const effectiveAt = new Date(NOW + (23 * 3600 + 59 * 60 + 59) * 1000).toISOString();
    const result = timeUntilEffective(effectiveAt, NOW);
    expect(result.elapsed).toBe(false);
    expect(result.hours).toBe(23);
    expect(result.minutes).toBe(59);
    expect(result.seconds).toBe(59);
  });

  it("returns elapsed when effectiveAt is in the past", () => {
    const effectiveAt = new Date(NOW - 1000).toISOString();
    expect(timeUntilEffective(effectiveAt, NOW)).toEqual({
      ms: 0, hours: 0, minutes: 0, seconds: 0, elapsed: true,
    });
  });

  it("returns elapsed when effectiveAt equals now", () => {
    const effectiveAt = new Date(NOW).toISOString();
    expect(timeUntilEffective(effectiveAt, NOW)).toMatchObject({ elapsed: true, ms: 0 });
  });

  it("returns elapsed for an unparseable effectiveAt", () => {
    expect(timeUntilEffective("not-a-date", NOW)).toMatchObject({ elapsed: true, ms: 0 });
  });

  it("accepts numeric timestamps as well as ISO strings", () => {
    const ms = 5 * 60 * 1000; // 5 min
    expect(timeUntilEffective(NOW + ms, NOW)).toMatchObject({ elapsed: false, hours: 0, minutes: 5, seconds: 0 });
  });
});
