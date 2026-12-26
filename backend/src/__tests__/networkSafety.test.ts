import * as StellarSdk from "@stellar/stellar-sdk";
import request from "supertest";
import { assertNetwork, NetworkMismatchError, scopedKey } from "../utils/networkScope";
import { KNOWN_PASSPHRASES } from "../utils/networkCheck";
import { assertEnvelopeNetworkMatches, parseSignedTransaction } from "../services/transactionEnvelope";
import { InvalidTransactionError } from "../services/stellarErrors";
import { parseClassicTransaction } from "../services/pendingTxs";
import { createWalletRouter } from "../routes/wallet";
import { StellarService } from "../services/stellar";
import { errorHandler } from "../middleware/errorHandler";
import { generateAccessToken } from "../utils/jwt";
import { config } from "../config";
import express from "express";

const OTHER_NETWORK =
  config.NETWORK_PASSPHRASE === KNOWN_PASSPHRASES.mainnet ? KNOWN_PASSPHRASES.testnet : KNOWN_PASSPHRASES.mainnet;

function signedPayment(passphrase: string, signer = StellarSdk.Keypair.random()) {
  const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(signer.publicKey(), "100"), {
    fee: "100",
    networkPassphrase: passphrase,
  })
    .addOperation(
      StellarSdk.Operation.payment({
        destination: StellarSdk.Keypair.random().publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: "10",
      })
    )
    .setTimeout(300)
    .build();
  tx.sign(signer);
  return { tx, signer, xdr: tx.toXDR() };
}

function expectWrongNetwork(fn: () => unknown) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(InvalidTransactionError);
    expect((err as InvalidTransactionError).code).toBe("INVALID_TRANSACTION");
    expect((err as InvalidTransactionError).details).toMatchObject({ reason: "WRONG_NETWORK" });
    return;
  }
  throw new Error("expected a WRONG_NETWORK rejection");
}

describe("Multi-Network Safety (#223)", () => {
  it("generates network-scoped Redis keys", () => {
    expect(scopedKey("json-cache:stellar.toml", "testnet")).toBe("orbit-wal:testnet:json-cache:stellar.toml");
    expect(scopedKey("json-cache:stellar.toml", "mainnet")).toBe("orbit-wal:mainnet:json-cache:stellar.toml");
    expect(scopedKey("orbit-wal:soroban-cache:key", "testnet")).toBe("orbit-wal:testnet:soroban-cache:key");
  });

  it("parseSignedTransaction rejects an envelope signed for a different network passphrase", () => {
    const { xdr } = signedPayment(KNOWN_PASSPHRASES.mainnet);
    expectWrongNetwork(() => parseSignedTransaction(xdr, KNOWN_PASSPHRASES.testnet));
  });

  it("parseSignedTransaction accepts an envelope signed for the matching network passphrase", () => {
    const { tx, signer, xdr } = signedPayment(KNOWN_PASSPHRASES.testnet);
    const parsed = parseSignedTransaction(xdr, KNOWN_PASSPHRASES.testnet);
    expect(parsed.hash).toBe(Buffer.from(tx.hash()).toString("hex"));
    expect(parsed.sourcePublicKey).toBe(signer.publicKey());
  });

  it("assertEnvelopeNetworkMatches checks the fee-bump fee source too, and lets unsigned envelopes through", () => {
    const { tx: inner } = signedPayment(KNOWN_PASSPHRASES.testnet);
    const feeSource = StellarSdk.Keypair.random();
    const bump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(feeSource, "200", inner, KNOWN_PASSPHRASES.testnet);
    // Sign the outer envelope for the other network, then re-read it under testnet.
    const wrongOuter = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(feeSource, "200", inner, KNOWN_PASSPHRASES.mainnet);
    wrongOuter.sign(feeSource);
    const reread = StellarSdk.TransactionBuilder.fromXDR(wrongOuter.toXDR(), KNOWN_PASSPHRASES.testnet);
    expectWrongNetwork(() => assertEnvelopeNetworkMatches(reread));

    bump.sign(feeSource);
    expect(() => assertEnvelopeNetworkMatches(bump)).not.toThrow();

    const unsigned = StellarSdk.TransactionBuilder.fromXDR(
      new StellarSdk.TransactionBuilder(new StellarSdk.Account(feeSource.publicKey(), "1"), {
        fee: "100",
        networkPassphrase: KNOWN_PASSPHRASES.testnet,
      })
        .addOperation(StellarSdk.Operation.bumpSequence({ bumpTo: "2" }))
        .setTimeout(60)
        .build()
        .toXDR(),
      KNOWN_PASSPHRASES.testnet
    );
    expect(() => assertEnvelopeNetworkMatches(unsigned)).not.toThrow();
  });

  it("parseClassicTransaction (submit-multisig, pending-txs) refuses a wrong-network signature", () => {
    const { xdr } = signedPayment(KNOWN_PASSPHRASES.mainnet);
    expectWrongNetwork(() => parseClassicTransaction(xdr, KNOWN_PASSPHRASES.testnet));
  });

  it("POST /wallet/submit-multisig answers 400 WRONG_NETWORK before touching Horizon", async () => {
    const stellar = { getAccountThresholds: jest.fn() } as unknown as StellarService;
    const app = express();
    app.use(express.json());
    app.use("/api/v1/wallet", createWalletRouter(stellar));
    app.use(errorHandler);
    const { xdr, signer } = signedPayment(OTHER_NETWORK);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await request(app)
      .post("/api/v1/wallet/submit-multisig")
      .set("Authorization", `Bearer ${generateAccessToken(signer.publicKey())}`)
      .send({ xdr })
      .expect(400);
    expect(res.body.error.code).toBe("INVALID_TRANSACTION");
    expect(res.body.error.details).toMatchObject({ reason: "WRONG_NETWORK" });
    expect(stellar.getAccountThresholds).not.toHaveBeenCalled();
  });

  it("sponsorFeeBump refuses to pay for a wrong-network envelope", async () => {
    const { sponsorFeeBump } = await import("../services/feeSponsorship");
    const cfg = config as unknown as Record<string, string | undefined>;
    cfg.FEE_SPONSOR_SECRET_KEY = StellarSdk.Keypair.random().secret();
    try {
      const { xdr, signer } = signedPayment(OTHER_NETWORK);
      await expect(
        sponsorFeeBump(signer.publicKey(), xdr, config.HORIZON_URL, config.NETWORK_PASSPHRASE)
      ).rejects.toMatchObject({ code: "INVALID_TRANSACTION", details: { reason: "WRONG_NETWORK" } });
    } finally {
      delete cfg.FEE_SPONSOR_SECRET_KEY;
    }
  });

  it("assertNetwork refuses state recorded on another network (idempotency replay)", () => {
    expect(() => assertNetwork(config.STELLAR_NETWORK)).not.toThrow();
    const other = config.STELLAR_NETWORK === "testnet" ? "mainnet" : "testnet";
    expect(() => assertNetwork(other)).toThrow(NetworkMismatchError);
    try {
      assertNetwork(other);
    } catch (err) {
      expect((err as NetworkMismatchError).status).toBe(400);
      expect((err as NetworkMismatchError).details).toMatchObject({ reason: "WRONG_NETWORK" });
    }
  });
});
