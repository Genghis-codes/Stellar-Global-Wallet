import request from "supertest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createWalletRouter } from "../../src/routes/wallet";
import { StellarService } from "../../src/services/stellar";
import { appWithRouter, authHeader } from "../helpers/routerApp";

const PASSPHRASE = process.env.NETWORK_PASSPHRASE as string;

function envelope(...ops: StellarSdk.xdr.Operation[]): string {
  const source = new StellarSdk.Account(StellarSdk.Keypair.random().publicKey(), "1");
  const builder = new StellarSdk.TransactionBuilder(source, { fee: "100", networkPassphrase: PASSPHRASE });
  ops.forEach((op) => builder.addOperation(op));
  return builder.setTimeout(60).build().toXDR();
}

describe("POST /api/v1/wallet/preview (#272)", () => {
  const app = appWithRouter("/api/v1/wallet", createWalletRouter(new StellarService()));
  const post = () => request(app).post("/api/v1/wallet/preview").set(authHeader());

  beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it("decodes a payment and flags a signer change", async () => {
    const destination = StellarSdk.Keypair.random().publicKey();
    const xdr = envelope(
      StellarSdk.Operation.payment({ destination, asset: StellarSdk.Asset.native(), amount: "5" }),
      StellarSdk.Operation.setOptions({ signer: { ed25519PublicKey: destination, weight: 1 } })
    );
    const res = await post().send({ xdr }).expect(200);
    expect(res.body.intents.map((i: { kind: string }) => i.kind)).toEqual(["payment", "signerChange"]);
    expect(res.body.risks.map((r: { code: string }) => r.code)).toContain("SIGNER_CHANGE");
    expect(res.body.fee).toBe("200");
  });

  it("rejects malformed XDR and unknown fields with 400", async () => {
    const bad = await post().send({ xdr: "not-xdr" }).expect(400);
    expect(bad.body.error.code).toBeDefined();
    await post().send({ xdr: "AAAA", extra: 1 }).expect(400);
  });

  it("requires authentication", async () => {
    await request(app).post("/api/v1/wallet/preview").send({ xdr: "AAAA" }).expect(401);
  });
});
