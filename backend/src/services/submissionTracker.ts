/**
 * Records every envelope this API relays to Horizon in `transaction_status`,
 * so clients can follow a submission through GET /transactions/status/:hash
 * and list their recent ones via GET /transactions/account/:id/statuses.
 *
 * Lifecycle:
 *   submitting -> success | failed          (Horizon answered)
 *   submitting -> pending -> success | failed | expired
 *                                           (Horizon timed out with a 504;
 *                                            the tracker polls the ledger
 *                                            until the envelope lands or its
 *                                            time bounds pass)
 *
 * Tracking is best effort: a database error is logged and never fails the
 * submission itself.
 */
import type { TransactionRecord, TransactionStatus, TransactionStore } from "./transactionStatus";

export interface SubmittedEnvelope {
  hash: string;
  accountId: string;
  fee?: string;
  operationCount?: number;
  /** Unix seconds after which the envelope can no longer land (its maxTime), if bounded. */
  maxTime?: number;
}

export interface SubmissionOutcome {
  status: Exclude<TransactionStatus, "submitting">;
  ledger?: number;
  errorMessage?: string;
  resultCodes?: string;
}

/** Looks a hash up on the ledger: null when Horizon doesn't know it (yet). */
export type LedgerLookup = (hash: string) => Promise<{ successful: boolean; ledger: number } | null>;

export interface SubmissionTrackerOptions {
  /** How often to re-check a pending (504) submission. */
  pollIntervalMs?: number;
  /** Give up polling after this long even if the envelope has no time bounds. */
  maxPollMs?: number;
  now?: () => number;
  /** Called after each status change (notifications / SSE fan-out). */
  onChange?: (record: TransactionRecord) => void;
}

export class SubmissionTracker {
  private readonly pollIntervalMs: number;
  private readonly maxPollMs: number;
  private readonly now: () => number;
  private readonly onChange?: (record: TransactionRecord) => void;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly store: TransactionStore,
    private readonly lookup: LedgerLookup,
    options: SubmissionTrackerOptions = {}
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.maxPollMs = options.maxPollMs ?? 10 * 60_000;
    this.now = options.now ?? Date.now;
    this.onChange = options.onChange;
  }

  /** Called right before the envelope is sent to Horizon. */
  async submitting(env: SubmittedEnvelope): Promise<void> {
    await this.safely(async () => {
      const record = await this.store.create({
        hash: env.hash,
        accountId: env.accountId,
        status: "submitting",
        fee: env.fee,
        operationCount: env.operationCount,
      });
      this.onChange?.(record);
    });
  }

  /** Called with Horizon's answer. A `pending` outcome starts ledger polling. */
  async settled(env: SubmittedEnvelope, outcome: SubmissionOutcome): Promise<void> {
    await this.safely(async () => {
      const record = await this.store.update(env.hash, outcome);
      this.onChange?.(record);
    });
    if (outcome.status === "pending") this.poll(env, this.now());
  }

  /** Stop all background polling (graceful shutdown, tests). */
  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private poll(env: SubmittedEnvelope, startedAt: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      void this.checkOnce(env, startedAt);
    }, this.pollIntervalMs);
    timer.unref?.();
    this.timers.add(timer);
  }

  private async checkOnce(env: SubmittedEnvelope, startedAt: number): Promise<void> {
    let found: Awaited<ReturnType<LedgerLookup>> = null;
    try {
      found = await this.lookup(env.hash);
    } catch {
      // Horizon hiccup: try again next interval.
    }
    if (found) {
      await this.settled(env, {
        status: found.successful ? "success" : "failed",
        ledger: found.ledger,
        errorMessage: found.successful ? undefined : "Transaction failed on the ledger",
      });
      return;
    }
    const nowMs = this.now();
    const pastBounds = env.maxTime !== undefined && env.maxTime > 0 && nowMs / 1000 > env.maxTime;
    if (pastBounds || nowMs - startedAt >= this.maxPollMs) {
      await this.settled(env, {
        status: pastBounds ? "expired" : "unknown",
        errorMessage: pastBounds
          ? "The transaction's time bounds passed before it reached the ledger"
          : "The transaction did not appear on the ledger in time; check again later",
      });
      return;
    }
    this.poll(env, startedAt);
  }

  private async safely(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      console.error("[submission-tracker] failed to record status", (err as Error).message);
    }
  }
}
