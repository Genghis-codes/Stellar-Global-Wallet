import * as StellarSdk from "@stellar/stellar-sdk";
import { SorobanService } from "../../../src/services/soroban";
import { GlobeWalletContract } from "../../../src/services/contracts/globeWallet";
import { SorobanSimulationError } from "../../../src/services/sorobanErrors";

describe("GlobeWalletContract.getAssets", () => {
  afterEach(() => jest.restoreAllMocks());

  it("encodes the user public key as an ScVal address and returns the decoded assets", async () => {
    const simulateSpy = jest
      .spyOn(SorobanService.prototype, "simulate")
      .mockResolvedValue([{ code: "XLM", issuer: null }]);

    const soroban = new SorobanService();
    const contract = new GlobeWalletContract(soroban);
    const userPublicKey = StellarSdk.Keypair.random().publicKey();

    const assets = await contract.getAssets(userPublicKey);

    expect(assets).toEqual([{ code: "XLM", issuer: null }]);
    expect(simulateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "get_assets",
        sourcePublicKey: userPublicKey,
        args: [StellarSdk.nativeToScVal(userPublicKey, { type: "address" })],
      })
    );
  });

  it("translates a raw contract error code into a readable name", async () => {
    jest
      .spyOn(SorobanService.prototype, "simulate")
      .mockRejectedValue(new SorobanSimulationError("Simulation failed: HostError: Error(Contract, #1005)", "HostError: Error(Contract, #1005)"));

    const contract = new GlobeWalletContract(new SorobanService());
    const promise = contract.getAssets(StellarSdk.Keypair.random().publicKey());

    await expect(promise).rejects.toThrow(/AssetNotFound \(contract error #1005\)/);
  });
});

