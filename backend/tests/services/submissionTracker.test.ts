import { SubmissionTracker } from "../../src/services/submissionTracker";
import type { TransactionStore } from "../../src/services/transactionStatus";
import { MemoryTxStore } from "../helpers/memoryTxStore";

const env = { hash: "a".repeat(64), accountId: "GACCOUNT", fee: "100", operationCount: 1 };

describe("SubmissionTracker", () => {
  afterEach(() => jest.useRealTimers());

  it("records submitting then the final Horizon outcome", async () => {
    const store = new MemoryTxStore();
    const changes: string[] = [];
    const tracker = new SubmissionTracker(store, async () => null, { onChange: (r) => changes.push(r.status) });
    await tracker.submitting(env);
    expect((await store.get(env.hash))?.status).toBe("submitting");
    await tracker.settled(env, { status: "success", ledger: 42 });
    expect(await store.get(env.hash)).toMatchObject({ status: "success", ledger: 42, operationCount: 1, fee: "100" });
    expect(changes).toEqual(["submitting", "success"]);
  });

  it("polls a pending submission until it lands on the ledger", async () => {
    jest.useFakeTimers();
    const store = new MemoryTxStore();
    const lookup = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ successful: true, ledger: 7 });
    const tracker = new SubmissionTracker(store, lookup, { pollIntervalMs: 1000 });
    await tracker.submitting(env);
    await tracker.settled(env, { status: "pending" });
    expect((await store.get(env.hash))?.status).toBe("pending");

    await jest.advanceTimersByTimeAsync(1000);
    expect((await store.get(env.hash))?.status).toBe("pending");
    await jest.advanceTimersByTimeAsync(1000);
    expect(await store.get(env.hash)).toMatchObject({ status: "success", ledger: 7 });
    expect(lookup).toHaveBeenCalledTimes(2);
    tracker.stop();
  });

  it("marks a pending submission expired once its time bounds pass", async () => {
    jest.useFakeTimers();
    let nowMs = 1_000_000_000;
    const store = new MemoryTxStore();
    const tracker = new SubmissionTracker(store, async () => null, { pollIntervalMs: 1000, now: () => nowMs });
    const bounded = { ...env, maxTime: nowMs / 1000 + 1 };
    await tracker.submitting(bounded);
    await tracker.settled(bounded, { status: "pending" });
    nowMs += 5000;
    await jest.advanceTimersByTimeAsync(1000);
    expect((await store.get(env.hash))?.status).toBe("expired");
    tracker.stop();
  });

  it("never throws when the store is down", async () => {
    const broken: TransactionStore = {
      create: jest.fn().mockRejectedValue(new Error("db down")),
      update: jest.fn().mockRejectedValue(new Error("db down")),
      get: jest.fn(),
      listForAccount: jest.fn(),
    };
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const tracker = new SubmissionTracker(broken, async () => null);
    await expect(tracker.submitting(env)).resolves.toBeUndefined();
    await expect(tracker.settled(env, { status: "failed" })).resolves.toBeUndefined();
    spy.mockRestore();
  });
});
