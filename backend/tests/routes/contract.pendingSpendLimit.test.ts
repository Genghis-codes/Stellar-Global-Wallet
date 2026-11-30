import request from "supertest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createContractRouter } from "../../src/routes/contract";
import { GlobeWalletContract } from "../../src/services/contracts/globeWallet";
import { SorobanService } from "../../src/services/soroban";
import { generateAccessToken } from "../../src/utils/jwt";
import { appWithRouter } from "../helpers/routerApp";

const passphrase = process.env.SOROBAN_NETWORK_PASSPHRASE as string;
const owner = StellarSdk.Keypair.random().publicKey();
const guardian = StellarSdk.Keypair.random().publicKey();
const XLM_SAC = StellarSdk.Asset.native().contractId(passphrase);
const as = (pk: string) => ({ Authorization: `Bearer ${generateAccessToken(pk)}` });

describe("queued spend-limit increase", () => {
  const contract = new GlobeWalletContract(new SorobanService(), "C".padEnd(56, "A"));
  const app = appWithRouter("/api/v1/contract", createContractRouter(contract));
  afterEach(() => jest.restoreAllMocks());

  it("reads the pending increase with its effective time", async () => {
    const simulate = jest
      .spyOn(SorobanService.prototype, "simulate")
      .mockResolvedValue({ limit: 1_500_000_000n, effective_at: 1_800_000_000n } as never);
    const res = await request(app).get(`/api/v1/contract/wallet/${owner}/spend-limit/pending/XLM`).expect(200);
    expect(res.body).toEqual({
      assetCode: "XLM",
      tokenId: XLM_SAC,
      pending: {
        limit: "150.0000000",
        limitStroops: "1500000000",
        unlimited: false,
        effectiveAt: new Date(1_800_000_000 * 1000).toISOString(),
      },
    });
    const call = simulate.mock.calls[0][0] as { method: string; args: StellarSdk.xdr.ScVal[] };
    expect(call.method).toBe("pending_spend_limit");
    expect(StellarSdk.scValToNative(call.args[1])).toBe(XLM_SAC);
  });

  it("returns pending: null when nothing is queued", async () => {
    jest.spyOn(SorobanService.prototype, "simulate").mockResolvedValue(undefined as never);
    const res = await request(app).get(`/api/v1/contract/wallet/${owner}/spend-limit/pending/XLM`).expect(200);
    expect(res.body.pending).toBeNull();
  });

  it("builds a cancellation signed by a guardian on the owner's behalf", async () => {
    const prepare = jest.spyOn(SorobanService.prototype, "prepareInvocation").mockResolvedValue({ xdr: "AAAA" } as never);
    await request(app)
      .post("/api/v1/contract/wallet/spend-limit/cancel/build")
      .set(as(guardian))
      .send({ caller: guardian, user: owner, assetCode: "XLM" })
      .expect(200, { xdr: "AAAA" });
    const call = prepare.mock.calls[0][0];
    expect(call.method).toBe("cancel_pending_spend_limit");
    expect(call.sourcePublicKey).toBe(guardian);
    expect(call.args.map((a) => StellarSdk.scValToNative(a))).toEqual([guardian, owner, XLM_SAC]);
  });

  it("only lets the caller build for themselves", async () => {
    await request(app)
      .post("/api/v1/contract/wallet/spend-limit/cancel/build")
      .set(as(owner))
      .send({ caller: guardian, user: owner, assetCode: "XLM" })
      .expect(403);
  });
});
