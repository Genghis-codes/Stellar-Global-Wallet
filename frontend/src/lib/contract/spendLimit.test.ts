import { describe, expect, it } from "vitest";
import {
  classifySpendLimitChange,
  parseSpendLimitInput,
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
