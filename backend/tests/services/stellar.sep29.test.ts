import * as StellarSdk from "@stellar/stellar-sdk";
import { StellarService } from "../../src/services/stellar";
import { MemoRequiredError } from "../../src/services/stellarErrors";

function fakeAccountResponse(publicKey: string, sequence: string, dataAttr?: Record<string, string>) {
  const account = new StellarSdk.Account(publicKey, sequence) as unknown as StellarSdk.Horizon.AccountResponse;
  if (dataAttr) {
    (account as any).data_attr = dataAttr;
  }
  return account;
}

describe("StellarService.buildPayment SEP-29 memo check (issue #6)", () => {
  beforeEach(() => {
    jest.spyOn(StellarSdk.Horizon.Server.prototype, "fetchBaseFee").mockResolvedValue(100);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("builds when destination does not require a memo", async () => {
    const sourceKeypair = StellarSdk.Keypair.random();
    const destination = StellarSdk.Keypair.random().publicKey();

    jest
      .spyOn(StellarSdk.Horizon.Server.prototype, "loadAccount")
      .mockImplementation(async (publicKey: string) => fakeAccountResponse(publicKey, "100"));

    const stellar = new StellarService();

    const result = await stellar.buildPayment({
      sourcePublicKey: sourceKeypair.publicKey(),
      destinationPublicKey: destination,
      amount: "10",
    });

    expect(result.xdr).toEqual(expect.any(String));
  });

  it("throws MemoRequiredError when destination requires memo but none is provided", async () => {
    const sourceKeypair = StellarSdk.Keypair.random();
    const destination = StellarSdk.Keypair.random().publicKey();

    // loadAccount is called twice: once for SEP-29 check (destination),
    // once for building the transaction (source).
    let callCount = 0;
    jest
      .spyOn(StellarSdk.Horizon.Server.prototype, "loadAccount")
      .mockImplementation(async (publicKey: string) => {
        callCount++;
        if (publicKey === destination) {
          return fakeAccountResponse(publicKey, "100", {
            "config.memo_required": "MQ==",
          });
        }
        return fakeAccountResponse(publicKey, "100");
      });

    const stellar = new StellarService();

    const promise = stellar.buildPayment({
      sourcePublicKey: sourceKeypair.publicKey(),
      destinationPublicKey: destination,
      amount: "10",
    });

    await expect(promise).rejects.toBeInstanceOf(MemoRequiredError);
    await expect(promise).rejects.toMatchObject({
      code: "MEMO_REQUIRED",
      retryable: false,
    });
    await expect(promise).rejects.toThrow(/requires a memo/);
  });

  it("builds when destination requires memo and one is provided", async () => {
    const sourceKeypair = StellarSdk.Keypair.random();
    const destination = StellarSdk.Keypair.random().publicKey();

    jest
      .spyOn(StellarSdk.Horizon.Server.prototype, "loadAccount")
      .mockImplementation(async (publicKey: string) => {
        if (publicKey === destination) {
          return fakeAccountResponse(publicKey, "100", {
            "config.memo_required": "MQ==",
          });
        }
        return fakeAccountResponse(publicKey, "100");
      });

    const stellar = new StellarService();

    const result = await stellar.buildPayment({
      sourcePublicKey: sourceKeypair.publicKey(),
      destinationPublicKey: destination,
      amount: "10",
      memo: "deposit-ref-123",
    });

    expect(result.xdr).toEqual(expect.any(String));
  });

  it("does not check memo when destination account does not exist", async () => {
    const sourceKeypair = StellarSdk.Keypair.random();
    const destination = StellarSdk.Keypair.random().publicKey();

    jest
      .spyOn(StellarSdk.Horizon.Server.prototype, "loadAccount")
      .mockImplementation(async (publicKey: string) => {
        if (publicKey === destination) {
          // Horizon answers 404 for an unfunded account.
          throw new StellarSdk.NotFoundError("Not Found", { status: 404 });
        }
        return fakeAccountResponse(publicKey, "100");
      });

    const stellar = new StellarService();

    const result = await stellar.buildPayment({
      sourcePublicKey: sourceKeypair.publicKey(),
      destinationPublicKey: destination,
      amount: "10",
    });

    expect(result.xdr).toEqual(expect.any(String));
  });

  it("destinationRequiresMemo returns true when SEP-29 data entry is set", async () => {
    const destination = StellarSdk.Keypair.random().publicKey();

    jest
      .spyOn(StellarSdk.Horizon.Server.prototype, "loadAccount")
      .mockImplementation(async (publicKey: string) => {
        return fakeAccountResponse(publicKey, "100", {
          "config.memo_required": "MQ==",
        });
      });

    const stellar = new StellarService();
    const result = await stellar.destinationRequiresMemo(destination);
    expect(result).toBe(true);
  });

  it("destinationRequiresMemo returns false when no data entry is set", async () => {
    const destination = StellarSdk.Keypair.random().publicKey();

    jest
      .spyOn(StellarSdk.Horizon.Server.prototype, "loadAccount")
      .mockImplementation(async (publicKey: string) => {
        return fakeAccountResponse(publicKey, "100");
      });

    const stellar = new StellarService();
    const result = await stellar.destinationRequiresMemo(destination);
    expect(result).toBe(false);
  });

  it("destinationRequiresMemo returns false when account does not exist", async () => {
    const destination = StellarSdk.Keypair.random().publicKey();

    jest
      .spyOn(StellarSdk.Horizon.Server.prototype, "loadAccount")
      .mockImplementation(async () => {
        throw new Error("Account does not exist");
      });

    const stellar = new StellarService();
    const result = await stellar.destinationRequiresMemo(destination);
    expect(result).toBe(false);
  });
});
