import request from "supertest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createWalletRouter } from "../../src/routes/wallet";
import { StellarService } from "../../src/services/stellar";
import { generateAccessToken } from "../../src/utils/jwt";
import { appWithRouter } from "../helpers/routerApp";

/**
 * Wallet routes that act as no account, or scope themselves, must work for
 * an account-bound session without naming an actor in the body.
 */
describe("wallet router account scoping", () => {
  const me = StellarSdk.Keypair.random().publicKey();
  const other = StellarSdk.Keypair.random().publicKey();
  const auth = { Authorization: `Bearer ${generateAccessToken(me)}` };
  const stellar = new StellarService();
  const app = appWithRouter("/api/v1/wallet", createWalletRouter(stellar));

  afterEach(() => jest.restoreAllMocks());

  it("finds strict-send paths without an actor field", async () => {
    jest.spyOn(stellar, "findStrictSendPaths").mockResolvedValue([] as never);
    await request(app)
      .post("/api/v1/wallet/paths/strict-send")
      .set(auth)
      .send({ sourceAmount: "1", destinationAsset: "XLM" })
      .expect(200, { paths: [] });
  });

  it("finds strict-receive paths without an actor field", async () => {
    jest.spyOn(stellar, "findStrictReceivePaths").mockResolvedValue([] as never);
    await request(app)
      .post("/api/v1/wallet/paths/strict-receive")
      .set(auth)
      .send({ destinationAmount: "1", destinationAsset: "XLM" })
      .expect(200, { paths: [] });
  });

  it("encodes and parses a payment request", async () => {
    const created = await request(app)
      .post("/api/v1/wallet/payment-requests")
      .set(auth)
      .send({ destination: me, amount: "5" })
      .expect(200);
    expect(created.body.uri).toMatch(/^web\+stellar:pay\?/);
    const parsed = await request(app)
      .post("/api/v1/wallet/payment-requests/parse")
      .set(auth)
      .send({ uri: created.body.uri })
      .expect(200);
    expect(parsed.body.fields.destination).toBe(me);
  });

  it("derives a muxed address for the caller's own account only", async () => {
    const res = await request(app).post(`/api/v1/wallet/${me}/muxed`).set(auth).send({ id: "9" }).expect(200);
    expect(res.body.baseAccount).toBe(me);
    await request(app).post(`/api/v1/wallet/${other}/muxed`).set(auth).send({ id: "9" }).expect(403);
  });

  it("still scopes build routes by their actor field", async () => {
    await request(app)
      .post("/api/v1/wallet/trustline/build")
      .set(auth)
      .send({ account: other, asset: { code: "USDC", issuer: other } })
      .expect(403);
  });
});
