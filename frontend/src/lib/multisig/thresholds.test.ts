import { describe, expect, it } from "vitest";
import {
  MAX_WEIGHT,
  canRemoveSigner,
  maxSafeThreshold,
  parseWeight,
  simulateSignerChange,
  totalWeight,
  type SignerSet,
  type ThresholdLevel,
} from "./thresholds";

const MASTER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const B = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const C = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";
const D = "GB3KJPLFUYN5VL6R3GU3EGCGVCKFDSD7BEDX42HWG5BWFCE3KQZWV822";

const single: SignerSet = { account: MASTER, signers: [{ key: MASTER, weight: 1 }], thresholds: { low: 0, medium: 0, high: 0 } };

const twoOfThree: SignerSet = {
  account: MASTER,
  signers: [
    { key: MASTER, weight: 1 },
    { key: B, weight: 1 },
    { key: C, weight: 1 },
  ],
  thresholds: { low: 1, medium: 2, high: 2 },
};

describe("simulateSignerChange — low / medium / high threshold table", () => {
  it.each<{
    name: string;
    level: ThresholdLevel;
    weights: number[];
    threshold: number;
    expectProblem: boolean;
  }>([
    // Low threshold boundary cases
    { name: "low threshold 0 with weight 1", level: "low", weights: [1], threshold: 0, expectProblem: false },
    { name: "low threshold equals total weight (1/1)", level: "low", weights: [1], threshold: 1, expectProblem: false },
    { name: "low threshold exceeds total weight (2/1)", level: "low", weights: [1], threshold: 2, expectProblem: true },
    { name: "low threshold equals asymmetric total (8/8)", level: "low", weights: [5, 2, 1], threshold: 8, expectProblem: false },
    { name: "low threshold exceeds asymmetric total (9/8)", level: "low", weights: [5, 2, 1], threshold: 9, expectProblem: true },
    { name: "low threshold at MAX_WEIGHT with enough weight", level: "low", weights: [200, 55], threshold: MAX_WEIGHT, expectProblem: false },
    { name: "low threshold at MAX_WEIGHT short by 1", level: "low", weights: [200, 54], threshold: MAX_WEIGHT, expectProblem: true },
    // Medium threshold boundary cases
    { name: "medium threshold 0 with weight 1", level: "medium", weights: [1], threshold: 0, expectProblem: false },
    { name: "medium threshold equals total (3/3)", level: "medium", weights: [1, 1, 1], threshold: 3, expectProblem: false },
    { name: "medium threshold exceeds total (4/3)", level: "medium", weights: [1, 1, 1], threshold: 4, expectProblem: true },
    { name: "medium threshold equals two-of-three weighted (2/3)", level: "medium", weights: [1, 1, 1], threshold: 2, expectProblem: false },
    { name: "medium threshold at MAX_WEIGHT exact", level: "medium", weights: [255], threshold: MAX_WEIGHT, expectProblem: false },
    { name: "medium threshold at MAX_WEIGHT short by 1", level: "medium", weights: [254], threshold: MAX_WEIGHT, expectProblem: true },
    // High threshold boundary cases
    { name: "high threshold 0 with weight 1", level: "high", weights: [1], threshold: 0, expectProblem: false },
    { name: "high threshold equals total (2/2)", level: "high", weights: [1, 1], threshold: 2, expectProblem: false },
    { name: "high threshold exceeds total (3/2)", level: "high", weights: [1, 1], threshold: 3, expectProblem: true },
    { name: "high threshold met by combined weights (10/11)", level: "high", weights: [5, 5, 1], threshold: 10, expectProblem: false },
    { name: "high threshold exceeds combined weights (12/11)", level: "high", weights: [5, 5, 1], threshold: 12, expectProblem: true },
    { name: "high threshold at MAX_WEIGHT with dual 255 signers", level: "high", weights: [255, 255], threshold: MAX_WEIGHT, expectProblem: false },
    { name: "high threshold exceeds zero total weight", level: "high", weights: [0], threshold: 1, expectProblem: true },
  ])("$name", ({ level, weights, threshold, expectProblem }) => {
    const keys = [MASTER, B, C, D];
    const base: SignerSet = {
      account: MASTER,
      signers: weights.map((weight, i) => ({ key: keys[i]!, weight })),
      thresholds: { low: 0, medium: 0, high: 0 },
    };
    const result = simulateSignerChange(base, { thresholds: { [level]: threshold } });
    if (expectProblem) {
      expect(result.problems.length).toBeGreaterThan(0);
      expect(result.warnings).toEqual([]);
    } else {
      expect(result.problems).toEqual([]);
    }
    expect(result.thresholds[level]).toBe(threshold);
  });

  it("reports problems for every unreachable threshold simultaneously", () => {
    const result = simulateSignerChange(single, { thresholds: { low: 2, medium: 3, high: 4 } });
    expect(result.problems).toHaveLength(3);
    expect(result.problems[0]).toMatch(/low threshold \(2\)/);
    expect(result.problems[1]).toMatch(/medium threshold \(3\)/);
    expect(result.problems[2]).toMatch(/high threshold \(4\)/);
  });
});

describe("simulateSignerChange — signer weight edge cases", () => {
  it("adds a signer and raises a threshold safely", () => {
    const result = simulateSignerChange(single, { addSigners: [{ key: B, weight: 1 }], thresholds: { high: 2 } });
    expect(result.problems).toEqual([]);
    expect(result.totalWeight).toBe(2);
    expect(result.thresholds).toEqual({ low: 0, medium: 0, high: 2 });
    expect(result.warnings).toContain(`Losing ${MASTER} would leave the account unable to meet its high threshold.`);
  });

  it("keeps current thresholds for fields left undefined", () => {
    const result = simulateSignerChange(twoOfThree, { thresholds: { low: undefined, high: 3 } });
    expect(result.thresholds).toEqual({ low: 1, medium: 2, high: 3 });
  });

  it("blocks zeroing every signer even when thresholds are all 0", () => {
    const result = simulateSignerChange(single, { masterWeight: 0 });
    expect(result.totalWeight).toBe(0);
    expect(result.signers).toEqual([]);
    expect(result.problems[0]).toMatch(/No signer would have any weight/);
  });

  it("blocks removals that drop below a threshold", () => {
    const result = simulateSignerChange(twoOfThree, { removeSigners: [B, C] });
    expect(result.problems.length).toBeGreaterThan(0);
  });

  it("ignores attempts to remove the master key and nonexistent keys", () => {
    const result = simulateSignerChange(twoOfThree, { removeSigners: [MASTER, D] });
    expect(result.signers.map((s) => s.key)).toEqual([MASTER, B, C]);
    expect(result.totalWeight).toBe(3);
  });

  it("treats weight 0 as removal and warns about a weightless master", () => {
    const result = simulateSignerChange(twoOfThree, { masterWeight: 0 });
    expect(result.signers.map((s) => s.key)).toEqual([B, C]);
    expect(result.warnings).toContain(
      "The master key will have no weight; only the other signers can act for this account.",
    );
  });

  it("applies addSigners after masterWeight and removeSigners after addSigners", () => {
    const overrideMaster = simulateSignerChange(twoOfThree, {
      masterWeight: 0,
      addSigners: [{ key: MASTER, weight: 5 }],
    });
    expect(overrideMaster.signers.find((s) => s.key === MASTER)?.weight).toBe(5);

    const addThenRemove = simulateSignerChange(twoOfThree, {
      addSigners: [{ key: D, weight: 10 }],
      removeSigners: [D],
    });
    expect(addThenRemove.signers.find((s) => s.key === D)).toBeUndefined();
    expect(addThenRemove.totalWeight).toBe(3);
  });

  it("drops signers added with weight 0 and ignores pre-existing weight-0 signers", () => {
    const result = simulateSignerChange(
      {
        account: MASTER,
        signers: [
          { key: MASTER, weight: 2 },
          { key: D, weight: 0 },
        ],
        thresholds: { low: 1, medium: 1, high: 2 },
      },
      { addSigners: [{ key: B, weight: 0 }] },
    );
    expect(result.signers).toEqual([{ key: MASTER, weight: 2 }]);
    expect(result.totalWeight).toBe(2);
  });

  it("warns when one signer alone meets the high threshold", () => {
    const result = simulateSignerChange(twoOfThree, { addSigners: [{ key: B, weight: 5 }] });
    expect(result.warnings).toContain("A single signer can still authorise high-threshold changes on its own.");
  });

  it("warns about unordered thresholds for both low>medium and medium>high", () => {
    expect(simulateSignerChange(twoOfThree, { thresholds: { low: 3, medium: 1 } }).warnings).toContain(
      "Thresholds are usually ordered low ≤ medium ≤ high.",
    );
    expect(simulateSignerChange(twoOfThree, { thresholds: { low: 1, medium: 3, high: 2 } }).warnings).toContain(
      "Thresholds are usually ordered low ≤ medium ≤ high.",
    );
  });

  it("does not emit single-signer warnings for a sole remaining signer", () => {
    const result = simulateSignerChange(single, { thresholds: { low: 1, medium: 1, high: 1 } });
    expect(result.problems).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("warns about losing a critical signer in an asymmetric quorum", () => {
    const asymmetric: SignerSet = {
      account: MASTER,
      signers: [
        { key: MASTER, weight: 5 },
        { key: B, weight: 2 },
        { key: C, weight: 1 },
      ],
      thresholds: { low: 1, medium: 3, high: 7 },
    };
    const result = simulateSignerChange(asymmetric, {});
    expect(result.problems).toEqual([]);
    expect(result.warnings).toContain(`Losing ${MASTER} would leave the account unable to meet its high threshold.`);
    expect(result.warnings).toContain(`Losing ${B} would leave the account unable to meet its high threshold.`);
    expect(result.warnings.some((w) => w.includes(C))).toBe(false);
  });
});

describe("canRemoveSigner", () => {
  it("allows removing a spare signer and a nonexistent signer", () => {
    expect(canRemoveSigner(twoOfThree, C)).toEqual({ ok: true });
    expect(canRemoveSigner(twoOfThree, D)).toEqual({ ok: true });
  });

  it("refuses the master key and removals that lock out", () => {
    expect(canRemoveSigner(twoOfThree, MASTER)).toEqual({
      ok: false,
      reason: "The master key can't be removed; set its weight to 0 instead.",
    });
    const tight: SignerSet = { ...twoOfThree, thresholds: { low: 1, medium: 3, high: 3 } };
    const verdict = canRemoveSigner(tight, B);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(/medium threshold/);
  });
});

describe("totalWeight / maxSafeThreshold / parseWeight", () => {
  it("sums weights including empty and >255 totals", () => {
    expect(totalWeight([])).toBe(0);
    expect(totalWeight([{ key: MASTER, weight: 0 }])).toBe(0);
    expect(totalWeight([{ key: MASTER, weight: 255 }, { key: B, weight: 255 }])).toBe(510);
  });

  it("caps maxSafeThreshold at the combined weight and at 255", () => {
    expect(maxSafeThreshold([])).toBe(0);
    expect(maxSafeThreshold(twoOfThree.signers)).toBe(3);
    expect(maxSafeThreshold([{ key: MASTER, weight: 255 }, { key: B, weight: 255 }])).toBe(MAX_WEIGHT);
  });

  it.each([
    ["0", { value: 0 }],
    ["00", { value: 0 }],
    [" 7 ", { value: 7 }],
    ["\t42\n", { value: 42 }],
    ["255", { value: 255 }],
    ["256", { error: "Must be 255 or less." }],
    ["9999999999", { error: "Must be 255 or less." }],
    ["-1", { error: "Enter a whole number." }],
    ["1.5", { error: "Enter a whole number." }],
    ["1e2", { error: "Enter a whole number." }],
    ["0x10", { error: "Enter a whole number." }],
    ["12a", { error: "Enter a whole number." }],
    ["", { error: "Enter a whole number." }],
    ["   ", { error: "Enter a whole number." }],
  ])("parseWeight(%j) -> %j", (raw, expected) => {
    expect(parseWeight(raw)).toEqual(expected);
  });
});
