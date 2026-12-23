import { describe, it, expect } from "vitest";
import { getRecoveryStateKind, recoveryTimeline, recoveryPermissions, parseRecoveryConfig, stateLabel, type RecoveryConfigInput } from "./recovery";
import type { RecoveryState, RecoveryProposal } from "../api/endpoints/contract";

// Test fixtures
const BASE_CONFIG = {
  threshold: 2,
  delayInLedgers: 1000,
} as const;

const BASE_GUARDIANS = ["G1", "G2", "G3"];

const BASE_STATE: RecoveryState = {
  guardians: BASE_GUARDIANS,
  guardianCount: 3,
  config: BASE_CONFIG,
  configured: true,
  proposal: null,
};

const INITIATED_PROPOSAL: RecoveryProposal = {
  newAdmin: "G_ADMIN",
  approvals: [],
  approvalsCount: 0,
  threshold: 2,
  approvalsRemaining: 2,
  quorumReached: false,
  readyAtLedger: null,
  latestLedger: 100,
  ledgersRemaining: null,
  executableAt: null,
  executable: false,
};

const APPROVED_PROPOSAL: RecoveryProposal = {
  newAdmin: "G_ADMIN",
  approvals: ["G1"],
  approvalsCount: 1,
  threshold: 2,
  approvalsRemaining: 1,
  quorumReached: false,
  readyAtLedger: null,
  latestLedger: 100,
  ledgersRemaining: null,
  executableAt: null,
  executable: false,
};

const QUORUM_REACHED_PROPOSAL: RecoveryProposal = {
  newAdmin: "G_ADMIN",
  approvals: ["G1", "G2"],
  approvalsCount: 2,
  threshold: 2,
  approvalsRemaining: 0,
  quorumReached: true,
  readyAtLedger: 200,
  latestLedger: 150,
  ledgersRemaining: 50,
  executableAt: new Date(Date.now() + 250000).toISOString(),
  executable: false,
};

const EXECUTABLE_PROPOSAL: RecoveryProposal = {
  newAdmin: "G_ADMIN",
  approvals: ["G1", "G2"],
  approvalsCount: 2,
  threshold: 2,
  approvalsRemaining: 0,
  quorumReached: true,
  readyAtLedger: 200,
  latestLedger: 300,
  ledgersRemaining: 0,
  executableAt: new Date(Date.now() - 50000).toISOString(),
  executable: true,
};

// ── State Machine Tests ──────────────────────────────────────────────────────

describe("getRecoveryStateKind", () => {
  it("returns none when recovery is not configured", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      configured: false,
      config: null,
    };
    expect(getRecoveryStateKind(state)).toBe("none");
  });

  it("returns none when no proposal exists but recovery is configured", () => {
    expect(getRecoveryStateKind(BASE_STATE)).toBe("none");
  });

  it("returns initiated when proposal exists but below quorum", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: INITIATED_PROPOSAL,
    };
    expect(getRecoveryStateKind(state)).toBe("initiated");
  });

  it("returns approved when quorum is reached but not executable", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: QUORUM_REACHED_PROPOSAL,
    };
    expect(getRecoveryStateKind(state)).toBe("approved");
  });

  it("returns executable when timelock has elapsed", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: EXECUTABLE_PROPOSAL,
    };
    expect(getRecoveryStateKind(state)).toBe("executable");
  });

  it("returns correct state for proposal at exactly quorum threshold", () => {
    const atQuorum: RecoveryProposal = {
      ...QUORUM_REACHED_PROPOSAL,
      approvals: ["G1", "G2"],
      approvalsCount: 2,
      quorumReached: true,
      executable: false,
    };
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: atQuorum,
    };
    expect(getRecoveryStateKind(state)).toBe("approved");
  });

  it("returns correct state for proposal above quorum threshold", () => {
    const aboveQuorum: RecoveryProposal = {
      ...QUORUM_REACHED_PROPOSAL,
      approvals: ["G1", "G2", "G3"],
      approvalsCount: 3,
      quorumReached: true,
      executable: false,
    };
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: aboveQuorum,
    };
    expect(getRecoveryStateKind(state)).toBe("approved");
  });

  it("returns executable when latestLedger >= readyAtLedger", () => {
    const executable: RecoveryProposal = {
      ...EXECUTABLE_PROPOSAL,
      latestLedger: 250, // >= readyAtLedger
      executable: true,
    };
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: executable,
    };
    expect(getRecoveryStateKind(state)).toBe("executable");
  });
});

describe("stateLabel", () => {
  it("returns label for each state", () => {
    expect(stateLabel("none")).toBe("No recovery in progress");
    expect(stateLabel("initiated")).toBe("Recovery initiated");
    expect(stateLabel("approved")).toBe("Recovery approved");
    expect(stateLabel("executable")).toBe("Recovery executable");
    expect(stateLabel("expired")).toBe("Recovery expired");
  });
});

// ── Timeline Tests ───────────────────────────────────────────────────────────

describe("recoveryTimeline", () => {
  it("returns correct timeline when no proposal exists", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: null,
    };
    const timeline = recoveryTimeline(state);

    expect(timeline).toHaveLength(4);
    expect(timeline[0]).toEqual({
      id: "initiated",
      title: "Initiate",
      detail: "A guardian proposes a new admin key.",
      status: "current",
    });
    expect(timeline[1]!.id).toBe("approvals");
    expect(timeline[2]!.id).toBe("timelock");
    expect(timeline[3]!.id).toBe("executable");
  });

  it("returns correct timeline when proposal is initiated but no approvals", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: INITIATED_PROPOSAL,
    };
    const timeline = recoveryTimeline(state);

    expect(timeline[0]!.id).toBe("initiated");
    expect(timeline[0]!.status).toBe("done");
    expect(timeline[1]!.id).toBe("approvals");
    expect(timeline[1]!.status).toBe("current");
    expect(timeline[2]!.id).toBe("timelock");
    expect(timeline[2]!.status).toBe("upcoming");
    expect(timeline[3]!.id).toBe("executable");
    expect(timeline[3]!.status).toBe("upcoming");
  });

  it("returns correct timeline when proposal has some approvals", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: APPROVED_PROPOSAL,
    };
    const timeline = recoveryTimeline(state);

    expect(timeline[1]!.status).toBe("current");
    expect(timeline[1]!.detail).toContain("1 of 2 approvals");
  });

  it("returns correct timeline when quorum is reached", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: QUORUM_REACHED_PROPOSAL,
    };
    const timeline = recoveryTimeline(state, 1703000000000);

    expect(timeline[0]!.status).toBe("done");
    expect(timeline[1]!.status).toBe("done");
    expect(timeline[2]!.id).toBe("timelock");
    expect(timeline[2]!.status).toBe("current");
    expect(timeline[3]!.id).toBe("executable");
    expect(timeline[3]!.status).toBe("upcoming");
  });

  it("returns correct timeline when proposal is executable", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: EXECUTABLE_PROPOSAL,
    };
    const timeline = recoveryTimeline(state);

    expect(timeline[2]!.status).toBe("done");
    expect(timeline[3]!.id).toBe("executable");
    expect(timeline[3]!.status).toBe("current");
    expect(timeline[3]!.detail).toBe("Ready: anyone can execute the recovery now.");
  });
});

// ── Permission Tests ─────────────────────────────────────────────────────────

describe("recoveryPermissions", () => {
  const testAdmin = "ADMIN_ACCOUNT";
  const testGuardian = "G1";
  const nonGuardian = "NOT_A_GUARDIAN";

  it("returns correct permissions when no proposal exists", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: null,
    };

    const perms = recoveryPermissions(testGuardian, state, testAdmin);

    expect(perms.isGuardian).toBe(true);
    expect(perms.isAdmin).toBe(false);
    expect(perms.canInitiate).toBe(true);
    expect(perms.canApprove).toBe(false);
    expect(perms.canRevoke).toBe(false);
    expect(perms.canExecute).toBe(false);
    expect(perms.canCancel).toBe(false);
  });

  it("returns correct permissions for a guardian with approval", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: APPROVED_PROPOSAL,
    };

    const perms = recoveryPermissions("G1", state, testAdmin);

    expect(perms.isGuardian).toBe(true);
    expect(perms.hasApproved).toBe(true);
    expect(perms.canApprove).toBe(false);
    expect(perms.canRevoke).toBe(true);
  });

  it("returns correct permissions for admin during init phase", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: INITIATED_PROPOSAL,
    };

    const perms = recoveryPermissions(testAdmin, state, testAdmin);

    expect(perms.isAdmin).toBe(true);
    expect(perms.canCancel).toBe(true);
    expect(perms.cancelBlockedReason).toBeUndefined();
  });

  it("returns correct permissions for admin after quorum (cannot cancel)", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: QUORUM_REACHED_PROPOSAL,
    };

    const perms = recoveryPermissions(testAdmin, state, testAdmin);

    expect(perms.canCancel).toBe(false);
    expect(perms.cancelBlockedReason).toBeDefined();
  });

  it("allows admin to cancel before timelock window closes", () => {
    // 2 of 4 guardians: quorum reached but no two-thirds supermajority.
    // Cancel window closes at readyAtLedger - delay / 2 = 200 - 50 = 150.
    const state: RecoveryState = {
      ...BASE_STATE,
      guardians: ["G1", "G2", "G3", "G4"],
      guardianCount: 4,
      config: { threshold: 2, delayInLedgers: 100 },
      proposal: {
        ...QUORUM_REACHED_PROPOSAL,
        latestLedger: 120,
        readyAtLedger: 200,
      },
    };

    const perms = recoveryPermissions(testAdmin, state, testAdmin);

    expect(perms.canCancel).toBe(true);
  });

  it("blocks admin from canceling after timelock window closes", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: {
        ...QUORUM_REACHED_PROPOSAL,
        latestLedger: 250, // Past cancel window
        readyAtLedger: 200,
      },
    };

    const perms = recoveryPermissions(testAdmin, state, testAdmin);

    expect(perms.canCancel).toBe(false);
    expect(perms.cancelBlockedReason).toBeDefined();
  });

  it("returns canExecute true when proposal is executable", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: EXECUTABLE_PROPOSAL,
    };

    const perms = recoveryPermissions(nonGuardian, state, testAdmin);

    expect(perms.canExecute).toBe(true);
  });

  it("returns canExecute false when proposal is in approved state", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: QUORUM_REACHED_PROPOSAL,
    };

    const perms = recoveryPermissions(nonGuardian, state, testAdmin);

    expect(perms.canExecute).toBe(false);
  });

  it("returns correct permissions for non-guardian", () => {
    const state: RecoveryState = {
      ...BASE_STATE,
      proposal: INITIATED_PROPOSAL,
    };

    const perms = recoveryPermissions(nonGuardian, state, testAdmin);

    expect(perms.isGuardian).toBe(false);
    expect(perms.canInitiate).toBe(false);
    expect(perms.canApprove).toBe(false);
    expect(perms.canRevoke).toBe(false);
  });
});

// ── Config Parsing Tests ─────────────────────────────────────────────────────

describe("parseRecoveryConfig", () => {
  it("validates threshold within bounds", () => {
    const result = parseRecoveryConfig("0", "24", 3);
    expect(result).toEqual({ field: "threshold", error: expect.any(String) });
  });

  it("validates delay within bounds", () => {
    const result = parseRecoveryConfig("2", "-1", 3);
    expect(result).toEqual({ field: "delay", error: expect.any(String) });
  });

  it("returns valid config when inputs are correct", () => {
    const result = parseRecoveryConfig("2", "24", 3);
    expect(result).not.toEqual({ field: "threshold", error: expect.any(String) });
    expect(result).not.toEqual({ field: "delay", error: expect.any(String) });
    const config = result as RecoveryConfigInput;
    expect(config.threshold).toBe(2);
    expect(config.delayInLedgers).toBeGreaterThan(0);
  });

  it("rejects threshold greater than guardian count", () => {
    const result = parseRecoveryConfig("5", "24", 3);
    expect(result).toEqual({ field: "threshold", error: expect.any(String) });
  });
});

