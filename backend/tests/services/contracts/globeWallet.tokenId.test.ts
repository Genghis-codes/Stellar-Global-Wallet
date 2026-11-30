import * as StellarSdk from "@stellar/stellar-sdk";
import { GlobeWalletContract } from "../../../src/services/contracts/globeWallet";
import { SorobanService } from "../../../src/services/soroban";

const passphrase = process.env.SOROBAN_NETWORK_PASSPHRASE as string;

describe("GlobeWalletContract.resolveTokenId (spend limits take the SAC address)", () => {
  const user = StellarSdk.Keypair.random().publicKey();
  const issuer = StellarSdk.Keypair.random().publicKey();
  const contract = new GlobeWalletContract(new SorobanService(), "C".padEnd(56, "A"));
  afterEach(() => jest.restoreAllMocks());

  it("maps XLM to the native SAC", async () => {
    await expect(contract.resolveTokenId(user, "XLM")).resolves.toBe(StellarSdk.Asset.native().contractId(passphrase));
  });

  it("maps code + issuer to that asset's SAC", async () => {
    await expect(contract.resolveTokenId(user, "USDC", issuer)).resolves.toBe(
      new StellarSdk.Asset("USDC", issuer).contractId(passphrase)
    );
  });

  it("passes a contract id through", async () => {
    const sac = new StellarSdk.Asset("USDC", issuer).contractId(passphrase);
    await expect(contract.resolveTokenId(user, sac)).resolves.toBe(sac);
  });

  it("finds the issuer on the user's asset list", async () => {
    jest.spyOn(contract, "getAssets").mockResolvedValue([{ code: "usdc", issuer }] as never);
    await expect(contract.resolveTokenId(user, "USDC")).resolves.toBe(
      new StellarSdk.Asset("usdc", issuer).contractId(passphrase)
    );
  });

  it("asks for an issuer when the code is unknown", async () => {
    jest.spyOn(contract, "getAssets").mockResolvedValue([] as never);
    await expect(contract.resolveTokenId(user, "EURC")).rejects.toMatchObject({ code: "ASSET_ISSUER_NOT_FOUND", status: 400 });
  });

  it("sends the SAC address to set_spend_limit", async () => {
    const prepare = jest.spyOn(SorobanService.prototype, "prepareInvocation").mockResolvedValue({} as never);
    await contract.buildSetSpendLimitTx({ user, assetCode: "USDC", assetIssuer: issuer, limit: "100" });
    const tokenArg = prepare.mock.calls[0][0].args[1];
    expect(StellarSdk.scValToNative(tokenArg)).toBe(new StellarSdk.Asset("USDC", issuer).contractId(passphrase));
  });
});
