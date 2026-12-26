/**
 * Push notification cleanup worker (#124).
 *
 * Runs hourly (started from index.ts) to:
 *   - Prune expired Expo tokens (based on expires_at)
 *   - Process Expo push receipts (stored ticket ids) and prune tokens whose
 *     receipt reports DeviceNotRegistered
 */

import { pool, withServiceRole } from "../db";
import { pruneInvalidTokens } from "./deviceRegistry";
import { fetchExpoReceipts, EXPO_RECEIPT_BATCH, ExpoReceipt } from "./pushSender";
import { metrics } from "./metrics";

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // Every hour
/** Expo recommends waiting ~15 minutes before fetching receipts. */
const RECEIPT_MIN_AGE_MINUTES = 15;
/** Receipts are only kept by Expo for ~24h; drop older tickets. */
const RECEIPT_MAX_AGE_HOURS = 24;

/**
 * Starts the push cleanup worker: one run now, then every hour. Returns a
 * stop function for graceful shutdown. Runs under the background service
 * role because devices/push_tickets are RLS-protected.
 */
export function startPushCleanupWorker(intervalMs: number = CLEANUP_INTERVAL_MS): () => void {
  console.log("[push-cleanup] starting");
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await withServiceRole(() => runCleanup(), { jobName: "pushCleanup" });
    } catch (err) {
      console.error("[push-cleanup] error during cleanup", (err as Error).message);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function runCleanup(): Promise<void> {
  const expired = await pruneExpiredTokens();
  console.log(`[push-cleanup] pruned ${expired} expired token(s)`);

  const { processed, pruned } = await processPendingReceipts();
  console.log(`[push-cleanup] processed ${processed} receipt(s), pruned ${pruned} token(s)`);
}

/** True when an Expo receipt means the token is dead and must be removed. */
export function isDeviceNotRegistered(receipt: ExpoReceipt | undefined): boolean {
  return !!receipt && receipt.status === "error" && receipt.details?.error === "DeviceNotRegistered";
}

/**
 * Fetches receipts for stored push tickets in batches and prunes tokens
 * whose receipt reports DeviceNotRegistered. Processed tickets and tickets
 * older than Expo's retention window are deleted.
 */
export async function processPendingReceipts(
  fetchReceipts: (ids: string[]) => Promise<Record<string, ExpoReceipt>> = fetchExpoReceipts
): Promise<{ processed: number; pruned: number }> {
  let processed = 0;
  let pruned = 0;

  await pool.query(
    `DELETE FROM push_tickets WHERE created_at < NOW() - ($1 || ' hours')::interval`,
    [String(RECEIPT_MAX_AGE_HOURS)]
  );

  const { rows } = await pool.query<{ ticket_id: string; account: string; token: string }>(
    `SELECT ticket_id, account, token FROM push_tickets
     WHERE created_at < NOW() - ($1 || ' minutes')::interval
     ORDER BY created_at ASC`,
    [String(RECEIPT_MIN_AGE_MINUTES)]
  );

  for (let i = 0; i < rows.length; i += EXPO_RECEIPT_BATCH) {
    const batch = rows.slice(i, i + EXPO_RECEIPT_BATCH);
    let receipts: Record<string, ExpoReceipt>;
    try {
      receipts = await fetchReceipts(batch.map((r) => r.ticket_id));
    } catch (err) {
      console.error("[push-cleanup] receipt fetch failed", (err as Error).message);
      continue; // retry on the next run
    }

    const done: string[] = [];
    const deadByAccount = new Map<string, string[]>();
    for (const row of batch) {
      const receipt = receipts[row.ticket_id];
      if (!receipt) continue; // not ready yet
      done.push(row.ticket_id);
      if (isDeviceNotRegistered(receipt)) {
        const list = deadByAccount.get(row.account) ?? [];
        list.push(row.token);
        deadByAccount.set(row.account, list);
      } else if (receipt.status === "error") {
        console.warn(
          `[push-cleanup] receipt error for ticket ${row.ticket_id}: ${receipt.details?.error ?? receipt.message}`
        );
      }
    }

    for (const [account, tokens] of deadByAccount) {
      const n = await pruneInvalidTokens(account, tokens);
      pruned += n;
      if (n > 0) metrics.pushTokensPruned.inc({ platform: "expo" }, n);
    }

    if (done.length > 0) {
      await pool.query(`DELETE FROM push_tickets WHERE ticket_id = ANY($1)`, [done]);
    }
    processed += done.length;
  }

  return { processed, pruned };
}

/**
 * Prunes tokens that have expired (expires_at < NOW).
 * Returns count of pruned tokens.
 */
async function pruneExpiredTokens(): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM devices WHERE expires_at IS NOT NULL AND expires_at < NOW()`
  );
  const count = (rowCount ?? 0);
  if (count > 0) {
    metrics.pushTokensExpired.inc({ platform: "expo" }, count);
  }
  return count;
}
