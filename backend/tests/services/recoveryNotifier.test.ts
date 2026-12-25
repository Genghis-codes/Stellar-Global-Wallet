/**
 * Unit tests for the recovery & guardian notifier (#383). Soroban RPC, the
 * SEP-30 server, Redis and Postgres are replaced with in-memory fakes.
 *
 * Event topics and bodies are real XDR emitted by the globe-wallet contract
 * (tests/fixtures/recoveryEvents.json, captured from the contract's own test
 * snapshots; see that file's "source" fields).
 */
import { EventEmitter } from "events";
import * as StellarSdk from "@stellar/stellar-sdk";

const mockRequest = jest.fn();
jest.mock("https", () => ({ __esModule: true, default: { request: mockRequest }, request: mockRequest }));
jest.mock("redis", () => ({ createClient: jest.fn() }));
jest.mock("../../src/db", () => ({
  withServiceRole: jest.fn((fn: (tx: unknown) => unknown) => fn({})),
}));
jest.mock("../../src/services/deviceRegistry", () => ({
  getDevicesForAccounts: jest.fn(),
}));
jest.mock("../../src/services/pushSender", () => ({
  sendPushToAll: jest.fn(),
}));
jest.mock("../../src/services/emailVerification", () => ({
  getVerifiedEmail: jest.fn(),
}));
jest.mock("../../src/services/emailNotifier", () => ({
  sendRecoveryAlertEmail: jest.fn(),
}));
jest.mock("../../src/utils/jwt", () => ({
  revokeAllSessions: jest.fn().mockResolvedValue(2),
}));
jest.mock("../../src/services/i18nHelper", () => ({
  tNotification: jest.fn((key: string) => key),
}));
jest.mock("../../src/services/assetMigrationNotifier", () => ({
  isAssetUntrackedTopic: jest.fn((a: string, b: string) => a === "migration" && b === "asset_untracked"),
  notifyAssetUntracked: jest.fn(),
}));
jest.mock("../../src/services/sorobanCache", () => ({
  bustContractCache: jest.fn().mockResolvedValue(undefined),
}));

import fs from "fs";
import path from "path";
import { config } from "../../src/config";
import { getDevicesForAccounts } from "../../src/services/deviceRegistry";
import { sendPushToAll } from "../../src/services/pushSender";
import { notifyAssetUntracked } from "../../src/services/assetMigrationNotifier";
import { bustContractCache } from "../../src/services/sorobanCache";
import { getVerifiedEmail } from "../../src/services/emailVerification";
import { sendRecoveryAlertEmail } from "../../src/services/emailNotifier";
import { revokeAllSessions } from "../../src/utils/jwt";
import {
  __testing,
  fetchSep30Signers,
  recoveryTopicFilters,
  type RecoveryEvent,
} from "../../src/services/recoveryNotifier";

const { processEvent, pollEvents, decodeTopics, setRedisClient, setContract, setRpc } = __testing;

interface Fixture {
  source: string;
  topic: string[];
  value: string;
}
const FIXTURES = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../fixtures/recoveryEvents.json"), "utf8")
) as Record<string, Fixture>;

const CONTRACT = "CBGLPMNSM4FWMIZ6FFBSRN7FNVCHCI2SLZNODA27LEOXFPLWNYEAEP3K";
const OWNER = StellarSdk.Keypair.random().publicKey();
const scv = (b64: string) => StellarSdk.xdr.ScVal.fromXDR(b64, "base64");
const native = (b64: string) => StellarSdk.scValToNative(scv(b64));

/** A getEvents-shaped event built from a real contract fixture. */
function fixtureEvent(name: string, id = name): RecoveryEvent {
  const f = FIXTURES[name];
  if (!f) throw new Error(`no fixture for ${name}`);
  return { id, contractId: CONTRACT, topic: f.topic.map(scv), value: scv(f.value), ledger: 1 };
}

// Addresses taken from the fixtures themselves.
const [INITIATOR, NEW_ADMIN] = native(FIXTURES.recovery_initiated.value) as string[];
const OTHER_GUARDIAN = native(FIXTURES.recovery_approved.value) as string;
const OLD_ADMIN = (native(FIXTURES.recovery_completed.value) as { old_admin: string }).old_admin;

function fakeRedis() {
  const keys = new Set<string>();
  return {
    isOpen: true,
    connect: jest.fn(),
    set: jest.fn(async (k: string) => {
      if (keys.has(k)) return null;
      keys.add(k);
      return "OK";
    }),
  };
}

/** Makes https.request answer with `body` (or fail with `error`) — SEP-30 only. */
function respondWith(body: unknown, error?: Error) {
  mockRequest.mockImplementation((_opts: unknown, cb: (res: EventEmitter) => void) => {
    const req = new EventEmitter() as EventEmitter & { write: jest.Mock; end: () => void };
    req.write = jest.fn();
    req.end = () => {
      if (error) {
        req.emit("error", error);
        return;
      }
      const res = new EventEmitter();
      cb(res);
      res.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
      res.emit("end");
    };
    return req;
  });
}

const devicesByAccount: Record<string, Array<{ locale: string }>> = {};
let redis: ReturnType<typeof fakeRedis>;
const contract = { getAdmin: jest.fn(), getGuardians: jest.fn() };
const originalSep30 = config.SEP30_SERVER_URL;

beforeEach(() => {
  jest.clearAllMocks();
  redis = fakeRedis();
  setRedisClient(redis as never);
  contract.getAdmin.mockResolvedValue(OWNER);
  contract.getGuardians.mockResolvedValue([INITIATOR, OTHER_GUARDIAN, OWNER]);
  setContract(contract);
  for (const k of Object.keys(devicesByAccount)) delete devicesByAccount[k];
  devicesByAccount[OWNER] = [{ locale: "en" }];
  devicesByAccount[OTHER_GUARDIAN] = [{ locale: "en" }];
  (getDevicesForAccounts as jest.Mock).mockImplementation(async (accounts: string[]) =>
    accounts.flatMap((a) => devicesByAccount[a] ?? [])
  );
  (config as { SEP30_SERVER_URL?: string }).SEP30_SERVER_URL = undefined;
});

afterAll(() => {
  setRedisClient(undefined);
  setContract(undefined);
  setRpc(undefined);
  (config as { SEP30_SERVER_URL?: string }).SEP30_SERVER_URL = originalSep30;
});

describe("decodeTopics (real contract XDR)", () => {
  it.each(Object.keys(FIXTURES).filter((k) => k !== "migration_asset_untracked"))(
    "decodes %s as (name, EVENT_VERSION)",
    (name) => {
      expect(decodeTopics(fixtureEvent(name))).toEqual({ name, second: 1 });
    }
  );

  it("decodes the migration notice's two-symbol topic", () => {
    expect(decodeTopics(fixtureEvent("migration_asset_untracked"))).toEqual({
      name: "migration",
      second: "asset_untracked",
    });
  });

  it("returns no name for a non-symbol first topic", () => {
    const e = { ...fixtureEvent("guardian_added"), topic: [StellarSdk.xdr.ScVal.scvU32(1)] };
    expect(decodeTopics(e).name).toBeNull();
  });
});

describe("processEvent", () => {
  it("on recovery_initiated alerts the owner (the admin), emails them, and asks the other guardians", async () => {
    (getVerifiedEmail as jest.Mock).mockResolvedValue("owner@example.com");
    await processEvent(fixtureEvent("recovery_initiated", "rec-1"));

    const calls = (sendPushToAll as jest.Mock).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][1]).toMatchObject({
      title: "recovery.initiated.title",
      data: { eventId: "rec-1", contractId: CONTRACT, event: "recovery_initiated" },
    });
    expect(calls[1][1]).toMatchObject({ title: "guardian.approval_needed.title", data: { ownerAddress: OWNER } });
    // Neither the owner nor the guardian who started the recovery is asked to approve.
    expect(getDevicesForAccounts).toHaveBeenLastCalledWith([OTHER_GUARDIAN], {});
    expect(getVerifiedEmail).toHaveBeenCalledWith(OWNER, {});
    expect(sendRecoveryAlertEmail).toHaveBeenCalledWith("owner@example.com", "rec-1", "en");
    expect(bustContractCache).toHaveBeenCalledWith(CONTRACT);
    expect(NEW_ADMIN).not.toBe(OWNER);
  });

  it.each([
    ["recovery_approved", "recovery.approved.title"],
    ["guardian_added", "guardian.added.title"],
    ["guardian_removed", "guardian.removed.title"],
    ["guardian_change_proposed", "guardian.change_proposed.title"],
  ])("alerts only the owner on %s", async (name, title) => {
    await processEvent(fixtureEvent(name));
    expect(sendPushToAll).toHaveBeenCalledTimes(1);
    expect((sendPushToAll as jest.Mock).mock.calls[0][1].title).toBe(title);
    expect(getDevicesForAccounts).toHaveBeenCalledWith([OWNER], {});
    expect(sendRecoveryAlertEmail).not.toHaveBeenCalled();
  });

  it("revokes the old admin's sessions on recovery_completed (#38)", async () => {
    await processEvent(fixtureEvent("recovery_completed"));
    expect(revokeAllSessions).toHaveBeenCalledWith(OLD_ADMIN);
    expect(sendPushToAll).not.toHaveBeenCalled();
    expect(contract.getAdmin).not.toHaveBeenCalled();
  });

  it("delegates the migration notice with the decoded body", async () => {
    await processEvent(fixtureEvent("migration_asset_untracked", "mig-1"));
    expect(notifyAssetUntracked).toHaveBeenCalledWith(
      native(FIXTURES.migration_asset_untracked.value),
      { eventId: "mig-1", contractId: CONTRACT }
    );
    expect(sendPushToAll).not.toHaveBeenCalled();
  });

  it("ignores events it does not watch", async () => {
    await processEvent(fixtureEvent("recovery_quorum_reached"));
    await processEvent(fixtureEvent("guardian_change_cancelled"));
    await processEvent(fixtureEvent("recovery_config_set"));
    await processEvent(fixtureEvent("admin_transferred"));
    expect(sendPushToAll).not.toHaveBeenCalled();
    expect(revokeAllSessions).not.toHaveBeenCalled();
  });

  it("is idempotent per event id", async () => {
    await processEvent(fixtureEvent("guardian_added", "g-1"));
    await processEvent(fixtureEvent("guardian_added", "g-1"));
    expect(sendPushToAll).toHaveBeenCalledTimes(1);
  });

  it("does not mark the event seen when the admin cannot be read, so a retry still alerts", async () => {
    contract.getAdmin.mockRejectedValueOnce(new Error("rpc down"));
    await expect(processEvent(fixtureEvent("recovery_initiated", "rec-retry"))).rejects.toThrow("rpc down");
    expect(redis.set).not.toHaveBeenCalled();

    await processEvent(fixtureEvent("recovery_initiated", "rec-retry"));
    expect((sendPushToAll as jest.Mock).mock.calls[0][1].title).toBe("recovery.initiated.title");
  });

  it("still alerts the owner when the guardian list cannot be read", async () => {
    contract.getGuardians.mockRejectedValueOnce(new Error("rpc down"));
    await expect(processEvent(fixtureEvent("recovery_initiated"))).resolves.toBeUndefined();
    expect(sendPushToAll).toHaveBeenCalledTimes(1);
  });

  it("surfaces a Redis failure", async () => {
    redis.set.mockRejectedValueOnce(new Error("redis down"));
    await expect(processEvent(fixtureEvent("guardian_added"))).rejects.toThrow("redis down");
  });

  it("swallows cache-bust failures", async () => {
    (bustContractCache as jest.Mock).mockRejectedValueOnce(new Error("cache down"));
    await expect(processEvent(fixtureEvent("guardian_removed"))).resolves.toBeUndefined();
  });

  describe("with a SEP-30 server", () => {
    beforeEach(() => {
      (config as { SEP30_SERVER_URL?: string }).SEP30_SERVER_URL = "https://recovery.example.com";
    });

    it("alerts the owner about pending identity verification", async () => {
      respondWith({ signers: [{ key: "k", type: "email", weight: 1, identityVerified: false }] });
      await processEvent(fixtureEvent("recovery_initiated"));
      const titles = (sendPushToAll as jest.Mock).mock.calls.map((c) => c[1].title);
      expect(titles).toContain("recovery.sep30.identity_pending.title");
    });

    it("keeps going when the SEP-30 lookup fails", async () => {
      respondWith(undefined, new Error("ECONNREFUSED"));
      await expect(processEvent(fixtureEvent("recovery_initiated"))).resolves.toBeUndefined();
      const titles = (sendPushToAll as jest.Mock).mock.calls.map((c) => c[1].title);
      expect(titles).toEqual(["recovery.initiated.title", "guardian.approval_needed.title"]);
    });

    it("fetchSep30Signers throws on a server error payload", async () => {
      respondWith({ error: "not found" });
      await expect(fetchSep30Signers(OWNER)).rejects.toThrow("SEP-30 error: not found");
    });
  });

  it("fetchSep30Signers returns [] without a configured server", async () => {
    await expect(fetchSep30Signers(OWNER)).resolves.toEqual([]);
    expect(mockRequest).not.toHaveBeenCalled();
  });
});

describe("pollEvents", () => {
  const rpc = { getLatestLedger: jest.fn(), getEvents: jest.fn() };
  beforeEach(() => setRpc(rpc as never));

  it("filters on the XDR (name, *) topics in chunks of at most five", async () => {
    rpc.getEvents.mockResolvedValue({ events: [], latestLedger: 99 });
    await pollEvents(10);
    const req = rpc.getEvents.mock.calls[0][0];
    expect(req.startLedger).toBe(10);
    for (const f of req.filters) {
      expect(f.contractIds).toEqual([config.GLOBE_WALLET_CONTRACT_ID]);
      expect(f.topics.length).toBeLessThanOrEqual(5);
    }
    const all = req.filters.flatMap((f: { topics: string[][] }) => f.topics);
    expect(all).toEqual(recoveryTopicFilters());
    // The recovery_initiated filter is the contract's real topic[0] XDR.
    expect(all).toContainEqual([FIXTURES.recovery_initiated.topic[0], "*"]);
    expect(rpc.getLatestLedger).not.toHaveBeenCalled();
  });

  it("starts from the latest ledger on the first poll and maps events", async () => {
    rpc.getLatestLedger.mockResolvedValue({ sequence: 500 });
    const e = fixtureEvent("guardian_added", "0001-1");
    rpc.getEvents.mockResolvedValue({
      latestLedger: 501,
      events: [{ ...e, contractId: new StellarSdk.Contract(CONTRACT) }],
    });
    const out = await pollEvents(0);
    expect(rpc.getEvents.mock.calls[0][0].startLedger).toBe(500);
    expect(out?.latestLedger).toBe(501);
    expect(out?.events[0]).toMatchObject({ id: "0001-1", contractId: CONTRACT });
    expect(decodeTopics(out!.events[0]).name).toBe("guardian_added");
  });

  it("propagates RPC errors to the poll loop", async () => {
    rpc.getEvents.mockRejectedValue(new Error("start ledger too old"));
    await expect(pollEvents(1)).rejects.toThrow("start ledger too old");
  });
});
