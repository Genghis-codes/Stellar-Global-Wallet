import { SECONDS_PER_LEDGER, formatDuration, ledgersToMs, msUntil } from "@/lib/countdown";
import type { RecoveryState } from "@/lib/api/endpoints/contract";
import type { RecoveryConfigView, RecoveryConfigInput } from "@globe-wallet/types";

/**
 * Social-recovery lifecycle of the globe-wallet contract, turned into a
 * timeline and per-role permissions for the UI:
 *
 *   initiate (a guardian) → approvals until threshold → timelock
 *   (`delayInLedgers`, armed when quorum is first reached) → execute (anyone)
 *
 * Guardians may revoke their approval; dropping below the threshold disarms
 * the timelock. The admin may cancel before quorum, or during the first half
 * of the timelock, but never once ≥ 2/3 of all guardians approved (#175).
 */

// ── State Machine ────────────────────────────────────────────────────────────

/**
 * Recovery states derived from contract data.
 * - `none`: No recovery configured or pending proposal
 * - `initiated`: Proposal exists but hasn't reached quorum
 * - `approved`: Quorum reached, waiting for timelock to expire
 * - `executable`: Timelock elapsed, recovery can be executed
 * - `expired`: Recovery was cancelled or executed (not modeled in contract state)
 */
export type RecoveryStateKind = "none" | "initiated" | "approved" | "executable" | "expired";

/**
 * Derive the current recovery state from contract data.
 * This is the pure state machine - all transitions are computed from inputs.
 */
export function getRecoveryStateKind(state: RecoveryState): RecoveryStateKind {
  // No recovery configured
  if (!state.configured || !state.config) {
    return "none";
  }

  // No active proposal
  if (!state.proposal) {
    return "none";
  }

  // Proposal exists, check if executable
  if (state.proposal.executable) {
    return "executable";
  }

  // Check if quorum has been reached
  if (state.proposal.quorumReached) {
    return "approved";
  }

  // Proposal exists but below threshold
  return "initiated";
}

/** Get the current state name for display. */
export function stateLabel(kind: RecoveryStateKind): string {
  switch (kind) {
    case "none":
      return "No recovery in progress";
    case "initiated":
      return "Recovery initiated";
    case "approved":
      return "Recovery approved";
    case "executable":
      return "Recovery executable";
    case "expired":
      return "Recovery expired";
  }
}

// ── Timeline ─────────────────────────────────────────────────────────────────

export type StepStatus = "done" | "current" | "upcoming";

export interface TimelineStep {
  id: "initiated" | "approvals" | "timelock" | "executable";
  title: string;
  detail: string;
  status: StepStatus;
}

/** Build timeline steps from recovery state. */
export function recoveryTimeline(state: RecoveryState, now: number = Date.now()): TimelineStep[] {
  const kind = getRecoveryStateKind(state);
  const proposal = state.proposal;
  const threshold = proposal?.threshold ?? state.config?.threshold ?? null;
  const delay = state.config?.delayInLedgers ?? null;
  const delayText = delay !== null ? `about ${formatDuration(ledgersToMs(delay))}` : "the configured delay";

  if (!proposal) {
    return [
      { id: "initiated", title: "Initiate", detail: "A guardian proposes a new admin key.", status: "current" },
      {
        id: "approvals",
        title: "Guardian approvals",
        detail: threshold !== null ? `${threshold} guardian approvals are needed.` : "Guardians approve the proposal.",
        status: "upcoming",
      },
      { id: "timelock", title: "Timelock", detail: `Waits ${delayText} once approved.`, status: "upcoming" },
      { id: "executable", title: "Execute", detail: "Anyone can then hand the wallet to the new admin.", status: "upcoming" },
    ];
  }

  const quorum = proposal.quorumReached;
  const approvalsDetail =
    threshold !== null
      ? `${proposal.approvalsCount} of ${threshold} approvals${quorum ? "" : ` (${proposal.approvalsRemaining ?? 0} to go)`}.`
      : `${proposal.approvalsCount} approvals.`;

  let timelockDetail = `Starts when the threshold is reached and lasts ${delayText}.`;
  if (quorum && !proposal.executable) {
    timelockDetail = proposal.executableAt
      ? `Unlocks in ${formatDuration(msUntil(proposal.executableAt, now))}.`
      : proposal.ledgersRemaining !== null
        ? `Unlocks in ${proposal.ledgersRemaining} ledgers.`
        : "Running.";
  } else if (proposal.executable) {
    timelockDetail = "Elapsed.";
  }

  return [
    {
      id: "initiated",
      title: "Initiated",
      detail: `New admin proposed: ${proposal.newAdmin}.`,
      status: "done",
    },
    { id: "approvals", title: "Guardian approvals", detail: approvalsDetail, status: quorum ? "done" : "current" },
    {
      id: "timelock",
      title: "Timelock",
      detail: timelockDetail,
      status: proposal.executable ? "done" : quorum ? "current" : "upcoming",
    },
    {
      id: "executable",
      title: "Execute",
      detail: proposal.executable ? "Ready: anyone can execute the recovery now." : "Not yet available.",
      status: proposal.executable ? "current" : "upcoming",
    },
  ];
}

export interface RecoveryPermissions {
  isGuardian: boolean;
  isAdmin: boolean;
  hasApproved: boolean;
  canInitiate: boolean;
  canApprove: boolean;
  canRevoke: boolean;
  canExecute: boolean;
  canCancel: boolean;
  /** Why the admin can't cancel, when they can't. */
  cancelBlockedReason?: string;
}

/** What `account` may do right now, given the recovery state and the contract admin. */
export function recoveryPermissions(
  account: string,
  state: RecoveryState,
  admin: string | null | undefined,
): RecoveryPermissions {
  const proposal = state.proposal;
  const isGuardian = state.guardians.includes(account);
  const isAdmin = Boolean(admin) && admin === account;
  const hasApproved = Boolean(proposal?.approvals.includes(account));

  // Determine current state for permission logic
  const kind = getRecoveryStateKind(state);

  let canCancel = false;
  let cancelBlockedReason: string | undefined;
  if (proposal && isAdmin) {
    // Supermajority blocks cancellation
    const supermajority = state.guardianCount > 0 && proposal.approvalsCount * 3 >= state.guardianCount * 2;
    if (supermajority) {
      cancelBlockedReason = "At least two thirds of the guardians approved, so the admin can no longer cancel.";
    } else if (kind === "none" || kind === "initiated") {
      // No proposal or below quorum: admin can cancel
      canCancel = true;
    } else if (kind === "approved" && state.config && proposal.readyAtLedger !== null && proposal.latestLedger !== null) {
      // Quorum reached but timelock not started: check cancel window
      const windowClosesAt = proposal.readyAtLedger - Math.floor(state.config.delayInLedgers / 2);
      canCancel = proposal.latestLedger < windowClosesAt;
      if (!canCancel) cancelBlockedReason = "The cancel window (first half of the timelock) has closed.";
    } else {
      cancelBlockedReason = "The cancel window can't be determined right now.";
    }
  }

  return {
    isGuardian,
    isAdmin,
    hasApproved,
    canInitiate: isGuardian && state.configured && !proposal,
    canApprove: isGuardian && Boolean(proposal) && !hasApproved,
    canRevoke: isGuardian && hasApproved,
    canExecute: kind === "executable",
    canCancel,
    cancelBlockedReason,
  };
}

/** Contract bound for the recovery threshold. */
export const MAX_RECOVERY_THRESHOLD = 100;
/** Longest recovery delay the form offers (30 days). */
export const MAX_RECOVERY_DELAY_HOURS = 24 * 30;

/**
 * Recovery config input for the settings form.
 * Threshold is 1..100 guardian approvals; delay is in ledgers.
 */
export interface RecoveryConfigInput {
  threshold: number;
  delayInLedgers: number;
}

/**
 * Validate the recovery settings form. The threshold can't exceed the number
 * of guardians (recovery would be impossible); the delay is entered in hours
 * and converted to ledgers.
 */
export function parseRecoveryConfig(
  thresholdText: string,
  delayHoursText: string,
  guardianCount: number,
): RecoveryConfigInput | { field: "threshold" | "delay"; error: string } {
  const threshold = Number(thresholdText);
  if (!/^\d+$/.test(thresholdText.trim()) || threshold < 1 || threshold > MAX_RECOVERY_THRESHOLD) {
    return { field: "threshold", error: `Enter a whole number from 1 to ${MAX_RECOVERY_THRESHOLD}.` };
  }
  if (threshold > guardianCount) {
    return {
      field: "threshold",
      error: guardianCount === 0 ? "Add a guardian first." : `There ${guardianCount === 1 ? "is only 1 guardian" : `are only ${guardianCount} guardians`}.`,
    };
  }
  const hours = Number(delayHoursText);
  if (!delayHoursText.trim() || !Number.isFinite(hours) || hours < 0 || hours > MAX_RECOVERY_DELAY_HOURS) {
    return { field: "delay", error: `Enter a delay from 0 to ${MAX_RECOVERY_DELAY_HOURS} hours.` };
  }
  return { threshold, delayInLedgers: Math.round((hours * 3600) / SECONDS_PER_LEDGER) };
}

/**
 * Convert a RecoveryConfigInput to RecoveryConfigView.
 * This is the contract-compatible type with delay in ledgers.
 */
export function toRecoveryConfig(input: RecoveryConfigInput): RecoveryConfigView {
  return {
    threshold: input.threshold,
    delayInLedgers: input.delayInLedgers,
  };
}
