/**
 * Recovery & guardian event notification worker (#89).
 *
 * Security-critical: the owner MUST be alerted the moment a recovery is
 * initiated, regardless of any notification preferences.  This closes the
 * attack window described below.
 *
 * Threat model
 * ────────────
 * Attacker: a compromised or malicious guardian (or someone who has obtained
 *           guardian keys out-of-band).
 * What they can do today (without this fix): silently call `initiate_recovery`
 *   on the contract and collect guardian approvals without the owner knowing
 *   until funds have moved.
 * What this fix does: as soon as the indexer observes a `recovery_initiated`
 *   or guardian-approval event, it pushes an alert to every device registered
 *   for the owner account.  Owner alerts bypass the quiet-hours/preferences
 *   check intentionally — the issue explicitly states "Cannot be disabled".
 *
 * Events watched (via Soroban RPC getEvents, poll loop; topics are XDR
 * `(Symbol name, u32 version)`, see "Contract events" below):
 *   recovery_initiated        → owner alert + email + guardian approval request
 *   recovery_approved         → owner alert
 *   recovery_completed        → revoke the old admin's API sessions (#38)
 *   guardian_added / _removed → owner alert
 *   guardian_change_proposed  → owner alert (timelocked guardian change queued)
 *   ("migration", "asset_untracked") → owner notice (#178, assetMigrationNotifier)
 *
 * SEP-30 recovery servers (#260)
 * ──────────────────────────────
 * Recovery can additionally be delegated to a SEP-30 recovery server as an
 * alternative to guardians.  When `SEP30_RECOVERY_SERVER_URL` is configured,
 * the notifier also watches the SEP-30 server for recovery signer activity
 * and alerts the owner.  SEP-30 servers require identity verification before
 * a signer can be registered; the notifier surfaces the verification state so
 * the owner is aware of pending identity checks.  SEP-30 is combined with
 * guardians — it does not replace them.
 *
 * Deduplication: event IDs from Soroban RPC are stored in Redis (SET NX,
 * 48-hour TTL) so retries never re-deliver.
 *
 * Cache invalidation: after processing state-mutating events (guardian changes,
 * recovery changes), bust the contract cache so subsequent reads reflect the
 * new on-chain state immediately.
 */

import * as StellarSdk from "@stellar/stellar-sdk";
import { createClient } from "redis";
import { config } from "../config";
import { withServiceRole } from "../db";
import { getDevicesForAccounts } from "./deviceRegistry";
import { sendPushToAll } from "./pushSender";
import { getVerifiedEmail } from "./emailVerification";
import { sendRecoveryAlertEmail } from "./emailNotifier";
import { revokeAllSessions } from "../utils/jwt";
import { tNotification } from "./i18nHelper";
import { isAssetUntrackedTopic, notifyAssetUntracked } from "./assetMigrationNotifier";
import { bustContractCache } from "./sorobanCache";
import { GlobeWalletContract } from "./contracts/globeWallet";
import { SorobanService } from "./soroban";

const DEDUP_KEY_PREFIX = `orbit-wal:${config.STELLAR_NETWORK}:notif-dedup:recovery:`;
const DEDUP_TTL_SECONDS = 48 * 60 * 60;
const POLL_INTERVAL_MS = 10_000; // poll every 10 s
const RECONNECT_DELAY_MS = 15_000;

let dedupClient: ReturnType<typeof createClient> | undefined;

function getDedupClient() {
  if (!dedupClient) {
    dedupClient = createClient({ url: config.REDIS_URL });
    dedupClient.on("error", (err: Error) =>
      console.error("[recovery-notifier] redis error", err.message)
    );
  }
  return dedupClient;
}

async function ensureDedupConnected() {
  const c = getDedupClient();
  if (!c.isOpen) await c.connect();
  return c;
}

async function markSeen(eventId: string): Promise<boolean> {
  const client = await ensureDedupConnected();
  const key = `${DEDUP_KEY_PREFIX}${eventId}`;
  const result = await client.set(key, "1", { NX: true, EX: DEDUP_TTL_SECONDS });
  return result === "OK";
}

// ---------------------------------------------------------------------------
// SEP-30 recovery server integration (#260)
// ---------------------------------------------------------------------------

/**
 * SEP-30 recovery signer as returned by the recovery server's
 * `GET /accounts/{account}/signers` endpoint.
 */
export interface Sep30RecoverySigner {
  key: string;
  type: "ed25519" | "hash-x" | "phone" | "email";
  weight: number;
  /** Identity verification state required by the SEP-30 server. */
  identityVerified?: boolean;
}

/**
 * Fetches the SEP-30 recovery signers registered for an account.  Returns an
 * empty list when no SEP-30 server is configured so guardian-only recovery
 * continues to work unchanged.
 */
export async function fetchSep30Signers(
  account: string
): Promise<Sep30RecoverySigner[]> {
  if (!config.SEP30_SERVER_URL) return [];

  const url = new URL(
    `/accounts/${encodeURIComponent(account)}/signers`,
    config.SEP30_SERVER_URL
  );

  const { default: https } = await import("https");
  const raw: string = await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: "GET",
        headers: { Accept: "application/json" },
      },
      (res) => {
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => resolve(Buffer.concat(chunks).toString()));
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });

  const parsed = JSON.parse(raw) as {
    signers?: Sep30RecoverySigner[];
    error?: string;
  };
  if (parsed.error) {
    throw new Error(`SEP-30 error: ${parsed.error}`);
  }
  return parsed.signers ?? [];
}

/**
 * Alerts the owner when SEP-30 recovery signers are registered or when an
 * identity verification is pending.  Combined with guardian recovery — this
 * does not replace guardian alerts.
 */
async function notifySep30Signers(
  ownerAddress: string,
  signers: Sep30RecoverySigner[],
  eventId: string
): Promise<void> {
  if (signers.length === 0) return;

  const ownerDevices = await getDevicesForAccounts([ownerAddress]);
  if (ownerDevices.length === 0) return;

  const locale = ownerDevices[0]?.locale ?? "en";
  const pendingIdentity = signers.some((s) => s.identityVerified === false);
  const titleKey = pendingIdentity
    ? ("recovery.sep30.identity_pending.title" as const)
    : ("recovery.sep30.signers.title" as const);
  const bodyKey = pendingIdentity
    ? ("recovery.sep30.identity_pending.body" as const)
    : ("recovery.sep30.signers.body" as const);

  await sendPushToAll(ownerDevices, {
    title: tNotification(titleKey, locale),
    body: tNotification(bodyKey, locale),
    data: {
      eventId,
      topic0: "recovery",
      topic1: pendingIdentity ? "sep30_identity_pending" : "sep30_signers",
    },
  });
  console.log(
    `[recovery-notifier] SEP-30 alert sent to ${ownerDevices.length} device(s) for ${ownerAddress}`
  );
}

// ---------------------------------------------------------------------------
// Contract events
// ---------------------------------------------------------------------------
//
// globe-wallet publishes every event as topics `(Symbol name, u32
// EVENT_VERSION)` with an XDR ScVal body (contract/contracts/globe-wallet/
// src/lib.rs `emit_event`). Bodies used here:
//   recovery_initiated       (guardian: Address, new_admin: Address)
//   recovery_approved        guardian: Address
//   recovery_completed       RecoveryCompletedEvent { old_admin, new_admin, ... }
//   guardian_added           guardian: Address
//   guardian_removed         guardian: Address
//   guardian_change_proposed (guardian: Address, add: bool, ready_at: u32)
// The asset-migration notice is the one exception: topics
// `("migration", "asset_untracked")`, body `(user, code, limit)`.
//
// None of the recovery/guardian bodies name the wallet owner, so the owner
// is the contract's current admin (read from the contract), and the guardians
// to ask for approval are the contract's guardian set.

/** A contract event as returned by `rpc.Server.getEvents` (decoded XDR). */
export interface RecoveryEvent {
  id: string;
  contractId: string;
  topic: StellarSdk.xdr.ScVal[];
  value: StellarSdk.xdr.ScVal;
  ledger: number;
}

/** Contract event name → owner-alert catalogue keys (spelled out for i18n:check). */
const OWNER_ALERTS: Record<string, { title: string; body: string }> = {
  recovery_initiated: { title: "recovery.initiated.title", body: "recovery.initiated.body" },
  recovery_approved: { title: "recovery.approved.title", body: "recovery.approved.body" },
  guardian_added: { title: "guardian.added.title", body: "guardian.added.body" },
  guardian_removed: { title: "guardian.removed.title", body: "guardian.removed.body" },
  guardian_change_proposed: {
    title: "guardian.change_proposed.title",
    body: "guardian.change_proposed.body",
  },
};

const WATCHED_EVENTS = [...Object.keys(OWNER_ALERTS), "recovery_completed"];

/** Contract reads the notifier needs; injectable for tests. */
export interface RecoveryContractPort {
  getAdmin(): Promise<string>;
  getGuardians(): Promise<string[]>;
}

/** Minimal getEvents surface of `rpc.Server`; injectable for tests. */
export interface RecoveryRpcPort {
  getLatestLedger(): Promise<{ sequence: number }>;
  getEvents(
    request: StellarSdk.rpc.Server.GetEventsRequest
  ): Promise<{ events: StellarSdk.rpc.Api.EventResponse[]; latestLedger: number }>;
}

let contractPort: RecoveryContractPort | undefined;
let rpcPort: RecoveryRpcPort | undefined;

function getContract(): RecoveryContractPort {
  if (!contractPort) {
    const wallet = new GlobeWalletContract(new SorobanService());
    contractPort = {
      getAdmin: async () => (await wallet.getAdminState()).admin,
      getGuardians: () => wallet.getGuardians(),
    };
  }
  return contractPort;
}

function getRpc(): RecoveryRpcPort {
  if (!rpcPort) {
    rpcPort = new StellarSdk.rpc.Server(config.SOROBAN_RPC_URL, {
      allowHttp: config.SOROBAN_RPC_URL.startsWith("http://"),
    });
  }
  return rpcPort;
}

/**
 * Starts the recovery-event notification worker.  Never returns — runs for
 * the lifetime of the process.  Call once from index.ts after startup.
 */
export async function startRecoveryNotifier(): Promise<void> {
  if (!config.GLOBE_WALLET_CONTRACT_ID) {
    console.warn(
      "[recovery-notifier] GLOBE_WALLET_CONTRACT_ID not set, worker disabled"
    );
    return;
  }

  console.log("[recovery-notifier] starting for contract", config.GLOBE_WALLET_CONTRACT_ID);
  if (config.SEP30_SERVER_URL) {
    console.log(
      "[recovery-notifier] SEP-30 recovery server enabled:",
      config.SEP30_SERVER_URL
    );
  }

  let startLedger = 0; // 0 = latest; will be updated after each poll

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const result = await pollEvents(startLedger);
      if (result !== null) {
        for (const event of result.events) {
          await processEvent(event);
        }
        // Advance only after every event was handled, so a failure (RPC,
        // Redis, DB) re-polls the same range; dedup skips the done ones.
        startLedger = result.latestLedger;
      }
    } catch (err) {
      console.error(
        "[recovery-notifier] poll error, retrying in",
        RECONNECT_DELAY_MS,
        "ms",
        (err as Error).message
      );
      await sleep(RECONNECT_DELAY_MS);
      continue;
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

const symbolTopic = (name: string) => StellarSdk.xdr.ScVal.scvSymbol(name).toXDR("base64");

/** getEvents topic filters: `(name, *)` for each watched event, plus the migration notice. */
export function recoveryTopicFilters(): string[][] {
  return [
    ...WATCHED_EVENTS.map((name) => [symbolTopic(name), "*"]),
    [symbolTopic("migration"), symbolTopic("asset_untracked")],
  ];
}

async function pollEvents(
  startLedger: number
): Promise<{ events: RecoveryEvent[]; latestLedger: number } | null> {
  const contractId = config.GLOBE_WALLET_CONTRACT_ID;
  if (!contractId) return null;
  const rpc = getRpc();
  const from = startLedger || (await rpc.getLatestLedger()).sequence;

  // Soroban RPC allows at most 5 topic filters per filter entry.
  const topics = recoveryTopicFilters();
  const filters: StellarSdk.rpc.Api.EventFilter[] = [];
  for (let i = 0; i < topics.length; i += 5) {
    filters.push({ type: "contract", contractIds: [contractId], topics: topics.slice(i, i + 5) });
  }

  const res = await rpc.getEvents({ startLedger: from, filters, limit: 100 });
  return {
    latestLedger: res.latestLedger,
    events: res.events.map((e) => ({
      id: e.id,
      contractId: e.contractId?.contractId() ?? contractId,
      topic: e.topic,
      value: e.value,
      ledger: e.ledger,
    })),
  };
}

function toNative(val: StellarSdk.xdr.ScVal | undefined): unknown {
  if (!val) return undefined;
  try {
    return StellarSdk.scValToNative(val);
  } catch {
    return undefined;
  }
}

/** `(name, second)` of an event's topics, decoded from XDR. */
function decodeTopics(event: RecoveryEvent): { name: string | null; second: unknown } {
  const name = toNative(event.topic[0]);
  return {
    name: typeof name === "string" ? name : null,
    second: toNative(event.topic[1]),
  };
}

const isAddress = (v: unknown): v is string =>
  typeof v === "string" && /^[GC][A-Z2-7]{55}$/.test(v);

async function processEvent(event: RecoveryEvent): Promise<void> {
  const { name, second } = decodeTopics(event);
  if (!name) return;
  const body = toNative(event.value);
  const alertKey = OWNER_ALERTS[name];

  // Before completion the owner is still the contract admin. Read it before
  // marking the event seen: if the read fails the poll loop retries the
  // event instead of dropping a security alert.
  const ownerAddress = alertKey ? await getContract().getAdmin() : undefined;

  const isNew = await markSeen(event.id);
  if (!isNew) return;

  if (isAssetUntrackedTopic(name, typeof second === "string" ? second : null)) {
    await notifyAssetUntracked(body, { eventId: event.id, contractId: event.contractId });
    return;
  }

  // #38 — once recovery executes, the old admin key is presumed lost or
  // stolen: revoke every API session it holds so a thief cannot keep using
  // a token minted before the recovery.
  if (name === "recovery_completed") {
    await revokeSessionsAfterRecovery(event.id, body);
    bustCache(event.contractId);
    return;
  }

  if (!alertKey || !isAddress(ownerAddress)) return;

  const isRecoveryInitiated = name === "recovery_initiated";
  const initiatingGuardian =
    isRecoveryInitiated && Array.isArray(body) && isAddress(body[0]) ? body[0] : undefined;

  // Owner notification — ALWAYS sent, cannot be disabled (#89 requirement).
  const ownerDevices = await withServiceRole(
    (tx) => getDevicesForAccounts([ownerAddress], tx),
    { jobName: "recoveryNotifier.ownerAlert" }
  );
  if (ownerDevices.length > 0) {
    const locale = ownerDevices[0]?.locale ?? "en";
    await sendPushToAll(ownerDevices, {
      title: tNotification(alertKey.title as never, locale),
      body: tNotification(alertKey.body as never, locale),
      data: { eventId: event.id, contractId: event.contractId, event: name },
    });
    console.log(
      `[recovery-notifier] owner alert (${name}) sent to ${ownerDevices.length} device(s) for ${ownerAddress}`
    );
  }

  if (isRecoveryInitiated) {
    // #90 — a recovery attempt also goes to the owner's verified email, so an
    // owner whose devices are lost or compromised still hears about it.
    try {
      const email = await withServiceRole((tx) => getVerifiedEmail(ownerAddress, tx), {
        jobName: "recoveryNotifier.ownerEmail",
      });
      if (email) {
        await sendRecoveryAlertEmail(email, event.id, ownerDevices[0]?.locale ?? "en");
      }
    } catch (err) {
      console.error("[recovery-notifier] recovery alert email failed", (err as Error).message);
    }

    // SEP-30 recovery server integration (#260): also surface any SEP-30
    // recovery signers so the owner sees the alternative recovery path.
    if (config.SEP30_SERVER_URL) {
      try {
        const signers = await fetchSep30Signers(ownerAddress);
        await notifySep30Signers(ownerAddress, signers, event.id);
      } catch (err) {
        console.error(
          "[recovery-notifier] SEP-30 signer lookup failed",
          (err as Error).message
        );
      }
    }

    // The other guardians need to approve (or know to refuse).
    await notifyGuardians(event, ownerAddress, initiatingGuardian);
  }

  bustCache(event.contractId);
}

function bustCache(contractId: string): void {
  // State-mutating events: make subsequent reads reflect the new on-chain state.
  bustContractCache(contractId).catch((err: Error) => {
    console.error(`[recovery-notifier] failed to bust cache for ${contractId}`, err.message);
  });
}

async function notifyGuardians(
  event: RecoveryEvent,
  ownerAddress: string,
  initiatingGuardian: string | undefined
): Promise<void> {
  let guardians: string[];
  try {
    guardians = await getContract().getGuardians();
  } catch (err) {
    console.error("[recovery-notifier] could not read guardians", (err as Error).message);
    return;
  }
  const others = guardians.filter(
    (g) => isAddress(g) && g !== ownerAddress && g !== initiatingGuardian
  );
  if (others.length === 0) return;

  const devices = await withServiceRole(
    (tx) => getDevicesForAccounts(others, tx),
    { jobName: "recoveryNotifier.guardianAlert" }
  );
  if (devices.length === 0) return;

  const locale = devices[0]?.locale ?? "en";
  await sendPushToAll(devices, {
    title: tNotification("guardian.approval_needed.title", locale),
    body: tNotification("guardian.approval_needed.body", locale),
    data: { eventId: event.id, contractId: event.contractId, ownerAddress },
  });
  console.log(
    `[recovery-notifier] guardian approval request sent to ${devices.length} device(s)`
  );
}

async function revokeSessionsAfterRecovery(eventId: string, body: unknown): Promise<void> {
  const oldAdmin =
    body && typeof body === "object" ? (body as { old_admin?: unknown }).old_admin : undefined;
  if (!isAddress(oldAdmin)) {
    console.warn(`[recovery-notifier] recovery_completed ${eventId} carries no old_admin; no sessions revoked`);
    return;
  }
  try {
    const revoked = await revokeAllSessions(oldAdmin);
    console.log(`[recovery-notifier] revoked ${revoked} session(s) of ${oldAdmin} after recovery ${eventId}`);
  } catch (err) {
    console.error("[recovery-notifier] session revocation after recovery failed", (err as Error).message);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Minimal Redis surface the notifier needs; lets tests inject a fake. */
export type RecoveryRedisPort = Pick<
  ReturnType<typeof createClient>,
  "isOpen" | "connect" | "set"
>;

/**
 * Test-only seams (#383). Exposes the event handler and decoder so they can
 * be exercised without Soroban RPC, Redis or Postgres, and lets a test inject
 * the Redis client, contract reads and RPC server.
 */
export const __testing = {
  processEvent,
  pollEvents,
  markSeen,
  decodeTopics,
  setRedisClient(client: RecoveryRedisPort | undefined): void {
    dedupClient = client as ReturnType<typeof createClient> | undefined;
  },
  setContract(port: RecoveryContractPort | undefined): void {
    contractPort = port;
  },
  setRpc(port: RecoveryRpcPort | undefined): void {
    rpcPort = port;
  },
};
