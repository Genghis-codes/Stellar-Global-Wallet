import request from "supertest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createApp } from "../../src/app";
import { generateAccessToken } from "../../src/utils/jwt";

// The API is non-custodial: the legacy secret-key endpoints are gone and no
// route accepts a Stellar secret seed in its body.
const app = createApp();
const account = StellarSdk.Keypair.random();
const auth = () => ({ Authorization: `Bearer ${generateAccessToken(account.publicKey())}` });

describe("non-custodial API: secret keys are never accepted", () => {
  beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it.each([
    "/api/v1/wallet/send",
    "/api/v1/wallet/path-payment-strict-send",
    "/api/v1/wallet/path-payment-strict-receive",
    "/api/v1/wallet/partial-transaction",
    "/api/v1/wallet/keypair",
    "/api/v1/contract/wallet/spend",
  ])("POST %s no longer exists", async (route) => {
    // Name the caller's account so the routers' account-scoping middleware
    // lets the request through to the 404 fallback.
    const res = await request(app).post(route).set(auth()).send({ sourcePublicKey: account.publicKey() });
    expect(res.status).toBe(404);
    expect(res.body).not.toHaveProperty("secretKey");
  });

  it("refuses a body carrying a secret seed under any field name, without echoing it", async () => {
    const seed = account.secret();
    const res = await request(app)
      .post("/api/v1/wallet/send/build")
      .set(auth())
      .send({
        sourcePublicKey: account.publicKey(),
        destinationPublicKey: StellarSdk.Keypair.random().publicKey(),
        amount: "1",
        memo: seed,
      });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(res.body.error.details[0].path).toBe("memo");
    expect(JSON.stringify(res.body)).not.toContain(seed);
  });

  it("refuses a nested seed and secret-key-named fields", async () => {
    const nested = await request(app)
      .post("/api/v1/wallet/submit")
      .set(auth())
      .send({ signedXdr: "AAAA", extra: { signers: [account.secret()] } });
    expect(nested.status).toBe(400);
    expect(nested.body.error.details[0].path).toBe("extra.signers[0]");

    const named = await request(app)
      .post("/api/v1/wallet/fee-bump")
      .set(auth())
      .send({ innerXdr: "AAAA", feeSource: account.publicKey(), feeSecretKey: "not-even-a-seed" });
    expect(named.status).toBe(400);
    expect(named.body.error.details[0].path).toBe("feeSecretKey");
  });
});
