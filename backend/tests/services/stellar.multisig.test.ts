import * as StellarSdk from "@stellar/stellar-sdk";
import { StellarService } from "../../src/services/stellar";

function fakeAccountResponse(publicKey: string, sequence: string) {
  return new StellarSdk.Account(publicKey, sequence) as unknown as StellarSdk.Horizon.AccountResponse;
}

describe("StellarService multi-signature (issue #8)", () => {
  afterEach(() => jest.restoreAllMocks());

  describe("buildPartialTransaction", () => {
    it("returns base64 XDR and transaction hash", async () => {
      jest
        .spyOn(StellarSdk.Horizon.Server.prototype, "loadAccount")
        .mockImplementation(async (publicKey: string) => fakeAccountResponse(publicKey, "100"));

      const stellar = new StellarService();
      const keypair = StellarSdk.Keypair.random();
      const result = await stellar.buildPartialTransaction({
        sourceSecretKey: keypair.secret(),
        destinationPublicKey: StellarSdk.Keypair.random().publicKey(),
        amount: "10",
      });

      expect(typeof result.xdr).toBe("string");
      expect(result.xdr.length).toBeGreaterThan(0);
      expect(typeof result.hash).toBe("string");
      expect(result.hash.length).toBe(64); // SHA-256 hex
    });

    it("produces valid XDR that can be deserialized with the network passphrase", async () => {
      jest
        .spyOn(StellarSdk.Horizon.Server.prototype, "loadAccount")
        .mockImplementation(async (publicKey: string) => fakeAccountResponse(publicKey, "100"));

      const stellar = new StellarService();
      const keypair = StellarSdk.Keypair.random();
      const { xdr } = await stellar.buildPartialTransaction({
        sourceSecretKey: keypair.secret(),
        destinationPublicKey: StellarSdk.Keypair.random().publicKey(),
        amount: "10",
      });

      // Deserializing the XDR must not throw
      const tx = new StellarSdk.Transaction(
        xdr,
        StellarSdk.Networks.TESTNET
      );
      expect(tx.operations).toHaveLength(1);
    });
  });
});
