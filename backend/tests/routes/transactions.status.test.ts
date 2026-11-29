import request from "supertest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createTransactionsRouter } from "../../src/routes/transactions";
import { createClientSigningRouter } from "../../src/routes/clientSigning";
import { StellarService } from "../../src/services/stellar";
import { SubmissionTracker } from "../../src/services/submissionTracker";
import { generateAccessToken } from "../../src/utils/jwt";
import { appWithRouter } from "../helpers/routerApp";
import { signedPayment } from "../helpers/signedTx";
import { MemoryTxStore } from "../helpers/memoryTxStore";
import express from "express";
import { errorHandler } from "../../src/middleware/errorHandler";

jest.mock("../../src/services/idempotency", () => ({
  getCachedResult: jest.fn(async () => null),
  cacheResult: jest.fn(async () => undefined),
}));

describe("submission tracking behind /api/v1/transactions", () => {
  afterEach(() => jest.restoreAllMocks());

  function wire() {
    const store = new MemoryTxStore();
    const stellar = new StellarService();
    const tracker = new SubmissionTracker(store, async () => null);
    stellar.setSubmissionTracker(tracker);
    const app = express();
    app.use(express.json());
    app.use("/api/v1/wallet", createClientSigningRouter(stellar));
    app.use("/api/v1/transactions", createTransactionsRouter(stellar, store));
    app.use(errorHandler);
    return { app, store, tracker };
  }

  it("records a relayed envelope and serves it from status/:hash and the account feed", async () => {
    const { app } = wire();
    const signed = signedPayment();
    jest
      .spyOn(StellarSdk.Horizon.Server.prototype, "submitTransaction")
      .mockResolvedValue({ hash: signed.hash, ledger: 77, successful: true } as never);
    const auth = { Authorization: `Bearer ${generateAccessToken(signed.keypair.publicKey())}` };

    await request(app).post("/api/v1/wallet/submit").set(auth).send({ signedXdr: signed.xdr }).expect(200);

    const status = await request(app).get(`/api/v1/transactions/status/${signed.hash}`).expect(200);
    expect(status.body).toMatchObject({ hash: signed.hash, status: "success", ledger: 77, accountId: signed.keypair.publicKey() });

    const feed = await request(app)
      .get(`/api/v1/transactions/account/${signed.keypair.publicKey()}/statuses`)
      .set(auth)
      .expect(200);
    expect(feed.body.transactions).toHaveLength(1);
    expect(feed.body.transactions[0].hash).toBe(signed.hash);
  });

  it("marks a 504 submission pending", async () => {
    const { app, store, tracker } = wire();
    const signed = signedPayment();
    jest
      .spyOn(StellarSdk.Horizon.Server.prototype, "submitTransaction")
      .mockRejectedValue(Object.assign(new Error("timeout"), { response: { status: 504 } }));
    const auth = { Authorization: `Bearer ${generateAccessToken(signed.keypair.publicKey())}` };

    await request(app).post("/api/v1/wallet/submit").set(auth).send({ signedXdr: signed.xdr }).expect(202);
    expect((await store.get(signed.hash))?.status).toBe("pending");
    tracker.stop();
  });

  it("returns 404 for an unknown hash", async () => {
    const app = appWithRouter("/api/v1/transactions", createTransactionsRouter(new StellarService(), new MemoryTxStore()));
    const res = await request(app).get(`/api/v1/transactions/status/${"b".repeat(64)}`).expect(404);
    expect(res.body.error.code).toBe("TRANSACTION_NOT_FOUND");
  });

  it("keeps another account's submissions private", async () => {
    const app = appWithRouter("/api/v1/transactions", createTransactionsRouter(new StellarService(), new MemoryTxStore()));
    const owner = StellarSdk.Keypair.random().publicKey();
    const other = StellarSdk.Keypair.random().publicKey();
    await request(app)
      .get(`/api/v1/transactions/account/${owner}/statuses`)
      .set({ Authorization: `Bearer ${generateAccessToken(other)}` })
      .expect(403);
  });
});
