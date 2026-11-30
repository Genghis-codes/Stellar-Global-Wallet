import request from "supertest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createWalletRouter } from "../../src/routes/wallet";
import { StellarService } from "../../src/services/stellar";
import { generateAccessToken } from "../../src/utils/jwt";
import { appWithRouter } from "../helpers/routerApp";
import { signedPayment } from "../helpers/signedTx";

const passphrase = StellarSdk.Networks.TESTNET;
const owner = StellarSdk.Keypair.random();
const cosigner = StellarSdk.Keypair.random();
const outsider = StellarSdk.Keypair.random();
const thresholds = {
  lowThreshold: 1,
  mediumThreshold: 2,
  highThreshold: 2,
  signers: [
    { key: owner.publicKey(), weight: 1 },
    { key: cosigner.publicKey(), weight: 1 },
  ],
};
const as = (kp: StellarSdk.Keypair) => ({ Authorization: `Bearer ${generateAccessToken(kp.publicKey())}` });

function payment(...signers: StellarSdk.Keypair[]) {
  const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(owner.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: passphrase,
  })
    .addOperation(
      StellarSdk.Operation.payment({ destination: outsider.publicKey(), asset: StellarSdk.Asset.native(), amount: "1" })
    )
    .setTimeout(300)
    .build();
  signers.forEach((kp) => tx.sign(kp));
  return tx;
}

describe("POST /wallet/submit-multisig (signed XDR only)", () => {
  const stellar = new StellarService();
  const app = appWithRouter("/api/v1/wallet", createWalletRouter(stellar));

  beforeEach(() => jest.spyOn(stellar, "getAccountThresholds").mockResolvedValue(thresholds));
  afterEach(() => jest.restoreAllMocks());

  it("refuses signer secret keys", async () => {
    const res = await request(app)
      .post("/api/v1/wallet/submit-multisig")
      .set(as(owner))
      .send({ xdr: payment(owner).toXDR(), signerSecretKeys: [cosigner.secret()] })
      .expect(400);
    expect(JSON.stringify(res.body)).not.toContain(cosigner.secret());
  });

  it("lets a co-signer submit a fully signed transaction", async () => {
    const tx = payment(owner, cosigner);
    const hash = Buffer.from(tx.hash()).toString("hex");
    const submit = jest
      .spyOn(StellarSdk.Horizon.Server.prototype, "submitTransaction")
      .mockResolvedValue({ hash, ledger: 9, successful: true } as never);
    const res = await request(app)
      .post("/api/v1/wallet/submit-multisig")
      .set(as(cosigner))
      .send({ xdr: tx.toXDR() })
      .expect(200);
    expect(res.body).toEqual({ hash, ledger: 9, successful: true });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("rejects a transaction below the threshold", async () => {
    const submit = jest.spyOn(StellarSdk.Horizon.Server.prototype, "submitTransaction");
    const res = await request(app)
      .post("/api/v1/wallet/submit-multisig")
      .set(as(owner))
      .send({ xdr: payment(owner).toXDR() })
      .expect(400);
    expect(res.body.error.code).toBe("INSUFFICIENT_SIGNATURES");
    expect(submit).not.toHaveBeenCalled();
  });

  it("rejects a caller who is not a signer", async () => {
    await request(app)
      .post("/api/v1/wallet/submit-multisig")
      .set(as(outsider))
      .send({ xdr: payment(owner, cosigner).toXDR() })
      .expect(403);
  });
});

describe("POST /wallet/fee-bump (unsigned envelope, no secret key)", () => {
  const stellar = new StellarService();
  const app = appWithRouter("/api/v1/wallet", createWalletRouter(stellar));
  const payer = StellarSdk.Keypair.random();

  beforeEach(() => jest.spyOn(StellarSdk.Horizon.Server.prototype, "fetchBaseFee").mockResolvedValue(100));
  afterEach(() => jest.restoreAllMocks());

  it("refuses a fee secret key", async () => {
    await request(app)
      .post("/api/v1/wallet/fee-bump")
      .set(as(payer))
      .send({ innerXdr: signedPayment().xdr, feeSource: payer.publicKey(), feeSecretKey: payer.secret() })
      .expect(400);
  });

  it("returns an unsigned fee-bump envelope paid by the caller", async () => {
    const inner = signedPayment();
    const res = await request(app)
      .post("/api/v1/wallet/fee-bump")
      .set(as(payer))
      .send({ innerXdr: inner.xdr, feeSource: payer.publicKey(), fee: "500" })
      .expect(200);
    expect(res.body).toMatchObject({ feeSource: payer.publicKey(), fee: "500", innerHash: inner.hash });
    const bump = StellarSdk.TransactionBuilder.fromXDR(res.body.xdr, passphrase) as StellarSdk.FeeBumpTransaction;
    expect(bump.feeSource).toBe(payer.publicKey());
    expect(bump.signatures).toHaveLength(0);
    expect(Buffer.from(bump.innerTransaction.hash()).toString("hex")).toBe(inner.hash);
    expect(Buffer.from(bump.hash()).toString("hex")).toBe(res.body.hash);
  });

  it("defaults the fee to twice the minimum rate", async () => {
    const res = await request(app)
      .post("/api/v1/wallet/fee-bump")
      .set(as(payer))
      .send({ innerXdr: signedPayment().xdr, feeSource: payer.publicKey() })
      .expect(200);
    expect(res.body.fee).toBe("200");
  });

  it("rejects a fee below the inner transaction's rate", async () => {
    const res = await request(app)
      .post("/api/v1/wallet/fee-bump")
      .set(as(payer))
      .send({ innerXdr: signedPayment().xdr, feeSource: payer.publicKey(), fee: "50" })
      .expect(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("only builds for the caller's own fee account", async () => {
    await request(app)
      .post("/api/v1/wallet/fee-bump")
      .set(as(payer))
      .send({ innerXdr: signedPayment().xdr, feeSource: outsider.publicKey() })
      .expect(403);
  });
});
