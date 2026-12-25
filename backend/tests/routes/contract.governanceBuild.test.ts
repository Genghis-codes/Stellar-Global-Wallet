import request from "supertest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createContractRouter } from "../../src/routes/contract";
import { GlobeWalletContract } from "../../src/services/contracts/globeWallet";
import { SorobanService } from "../../src/services/soroban";
import { generateAccessToken } from "../../src/utils/jwt";
import { appWithRouter } from "../helpers/routerApp";

const admin = StellarSdk.Keypair.random().publicKey();
const other = StellarSdk.Keypair.random().publicKey();
const guardian = StellarSdk.Keypair.random().publicKey();
const hash = "ab".repeat(32);
const as = (pk: string) => ({ Authorization: `Bearer ${generateAccessToken(pk)}` });

describe("guardian change / recovery config / upgrade build routes", () => {
  // Every WASM hash counts as uploaded here; the #366 check has its own tests.
  const contract = new GlobeWalletContract(new SorobanService(), "C".padEnd(56, "A"), async () => true);
  const app = appWithRouter("/api/v1/contract", createContractRouter(contract));
  let prepare: jest.SpyInstance;
  beforeEach(() => {
    prepare = jest.spyOn(SorobanService.prototype, "prepareInvocation").mockResolvedValue({ xdr: "AAAA" } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  const native = () => prepare.mock.calls[0][0].args.map((a: StellarSdk.xdr.ScVal) => StellarSdk.scValToNative(a));

  it("reads the pending guardian change with an ETA", async () => {
    jest
      .spyOn(SorobanService.prototype, "simulate")
      .mockResolvedValue({ guardian, add: true, ready_at: 1100 } as never);
    jest.spyOn(SorobanService.prototype, "getLatestLedger").mockResolvedValue(1000 as never);
    const res = await request(app).get("/api/v1/contract/wallet/guardians/pending-change").expect(200);
    expect(res.body.change).toMatchObject({ guardian, add: true, readyAtLedger: 1100 });
    expect(Date.parse(res.body.change.readyAt)).toBeGreaterThan(Date.now() + 400_000);
  });

  it("builds apply_guardian_change for anyone", async () => {
    await request(app)
      .post("/api/v1/contract/wallet/guardians/change/apply/build")
      .set(as(other))
      .send({ sourcePublicKey: other })
      .expect(200);
    expect(prepare.mock.calls[0][0]).toMatchObject({ method: "apply_guardian_change", sourcePublicKey: other, args: [] });
  });

  it("builds cancel_guardian_change for the admin only", async () => {
    await request(app)
      .post("/api/v1/contract/wallet/guardians/change/cancel/build")
      .set(as(admin))
      .send({ admin })
      .expect(200);
    expect(native()).toEqual([admin]);
    await request(app)
      .post("/api/v1/contract/wallet/guardians/change/cancel/build")
      .set(as(other))
      .send({ admin })
      .expect(403);
  });

  it("builds set_recovery_config with u32 arguments", async () => {
    await request(app)
      .post("/api/v1/contract/wallet/recovery/config/build")
      .set(as(admin))
      .send({ admin, threshold: 2, delayInLedgers: 17280 })
      .expect(200);
    expect(prepare.mock.calls[0][0].method).toBe("set_recovery_config");
    expect(native()).toEqual([admin, 2, 17280]);
  });

  it("validates the recovery config", async () => {
    await request(app)
      .post("/api/v1/contract/wallet/recovery/config/build")
      .set(as(admin))
      .send({ admin, threshold: 0, delayInLedgers: -1 })
      .expect(400);
  });

  it("builds propose_upgrade and execute_upgrade with the wasm hash as bytes", async () => {
    await request(app)
      .post("/api/v1/contract/upgrade/propose/build")
      .set(as(admin))
      .send({ proposer: admin, wasmHash: hash, delayInLedgers: 100 })
      .expect(200);
    const [proposer, wasm, delay] = native();
    expect([proposer, Buffer.from(wasm).toString("hex"), delay]).toEqual([admin, hash, 100]);

    prepare.mockClear();
    await request(app)
      .post("/api/v1/contract/upgrade/execute/build")
      .set(as(admin))
      .send({ executor: admin, wasmHash: hash })
      .expect(200);
    expect(prepare.mock.calls[0][0].method).toBe("execute_upgrade");
  });

  it("rejects a malformed wasm hash and another account's upgrade", async () => {
    await request(app)
      .post("/api/v1/contract/upgrade/propose/build")
      .set(as(admin))
      .send({ proposer: admin, wasmHash: "xyz", delayInLedgers: 1 })
      .expect(400);
    await request(app)
      .post("/api/v1/contract/upgrade/execute/build")
      .set(as(other))
      .send({ executor: admin, wasmHash: hash })
      .expect(403);
  });
});
