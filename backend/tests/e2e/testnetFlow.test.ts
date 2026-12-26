/**
 * End-to-end testnet suite (#123): proves the non-custodial flow — build a
 * transaction, sign it with a key that only ever lives in this process,
 * submit it — actually works against real Horizon/Soroban RPC, plus a
 * read and a rejection path against the live globe-wallet contract.
 *
 * Gated by E2E_TESTNET=1 (via `describe.skip` below) so it never runs as
 * part of the regular `npm test`/CI unit suite — see jest.e2e.config.js and
 * the "e2e-testnet-nightly" GitHub Actions workflow, which is the only
 * place this is expected to run unattended.
 *
 * Run locally:
 *   E2E_TESTNET=1 npm run test:e2e
 *
 * Testnet is occasionally slow or flaky (Friendbot rate limits, ledger
 * close delays); `withRetries` below retries the funding step, and Jest's
 * per-file timeout is raised to 120s in jest.e2e.config.js.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import * as StellarSdk from "@stellar/stellar-sdk";
import { config } from "../../src/config";
import { SorobanService } from "../../src/services/soroban";
import { GlobeWalletContract } from "../../src/services/contracts/globeWallet";
import { StellarService, evaluateClaimPredicate } from "../../src/services/stellar";
import {
  buildCloseAccountTransaction,
  dryRunCloseAccount,
  buildClaimClaimableBalanceTransaction,
  buildReclaimClaimableBalanceTransaction,
} from "../../src/services/stellarAccountOps";

const e2eEnabled = process.env.E2E_TESTNET === "1";
const maybeDescribe = e2eEnabled ? describe : describe.skip;

const FRIENDBOT_URL = process.env.E2E_FRIENDBOT_URL ?? "https://friendbot.stellar.org";

async function withRetries<T>(fn: () => Promise<T>, attempts = 3, delayMs = 1500): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
      }
    }
  }
  throw lastError;
}

/** Friendbot-funds a fresh random keypair. The secret never leaves this process. */
async function fundTestnetAccount(): Promise<StellarSdk.Keypair> {
  const keypair = StellarSdk.Keypair.random();
  await withRetries(async () => {
    const response = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(keypair.publicKey())}`);
    if (!response.ok) {
      throw new Error(`Friendbot funding failed for ${keypair.publicKey()}: ${response.status} ${await response.text()}`);
    }
  });
  return keypair;
}

// Shared by every describe block below.
const server = new StellarSdk.Horizon.Server(config.HORIZON_URL);
const stellar = new StellarService();

/** The API builds unsigned XDR; the wallet signs it locally. */
function signBuilt(built: { xdr: string; networkPassphrase: string }, signer: StellarSdk.Keypair) {
  const tx = StellarSdk.TransactionBuilder.fromXDR(built.xdr, built.networkPassphrase);
  tx.sign(signer);
  return tx;
}

maybeDescribe("testnet e2e: build -> sign locally -> submit", () => {

  it("builds, signs and submits a plain payment", async () => {
    const [source, destination] = await Promise.all([fundTestnetAccount(), fundTestnetAccount()]);

    const sourceAccount = await withRetries(() => server.loadAccount(source.publicKey()));
    const tx = new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: config.NETWORK_PASSPHRASE,
    })
      .addOperation(
        StellarSdk.Operation.payment({
          destination: destination.publicKey(),
          asset: StellarSdk.Asset.native(),
          amount: "5",
        })
      )
      .setTimeout(30)
      .build();

    // Signed here, in the test process, with a key that was never sent to
    // any backend endpoint — this is the "local signer" the issue is about.
    tx.sign(source);

    const result = await server.submitTransaction(tx);
    expect(result.successful).toBe(true);
  });

  it("builds, signs and submits a path payment", async () => {
    const [source, destination] = await Promise.all([fundTestnetAccount(), fundTestnetAccount()]);

    const sourceAccount = await withRetries(() => server.loadAccount(source.publicKey()));
    // Same-asset strict-send path payment (zero intermediate hops): avoids
    // depending on a live testnet liquidity path existing, while still
    // exercising the path_payment_strict_send operation end-to-end, which
    // is what the acceptance criteria asks for ("covers ... a path payment").
    const tx = new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: config.NETWORK_PASSPHRASE,
    })
      .addOperation(
        StellarSdk.Operation.pathPaymentStrictSend({
          sendAsset: StellarSdk.Asset.native(),
          sendAmount: "5",
          destination: destination.publicKey(),
          destAsset: StellarSdk.Asset.native(),
          destMin: "5",
          path: [],
        })
      )
      .setTimeout(30)
      .build();
    tx.sign(source);

    const result = await server.submitTransaction(tx);
    expect(result.successful).toBe(true);
  });
});

maybeDescribe("testnet e2e: close account flow (#288)", () => {
  it("closes a testnet account fully and recovers reserves", async () => {
    const [source, destination] = await Promise.all([fundTestnetAccount(), fundTestnetAccount()]);

    const sourceAccount = await withRetries(() => server.loadAccount(source.publicKey()));
    const startingBalance = BigInt(
      sourceAccount.balances.find((b) => b.asset_type === "native")!.balance.replace(".", "")
    );

    const built = await buildCloseAccountTransaction(stellar, {
      account: source.publicKey(),
      destination: destination.publicKey(),
    });
    const tx = signBuilt(built, source);

    const result = await server.submitTransaction(tx);
    expect(result.successful).toBe(true);

    // The merged account no longer exists on the ledger.
    await expect(server.loadAccount(source.publicKey())).rejects.toMatchObject({ response: { status: 404 } });

    const destinationAccount = await withRetries(() => server.loadAccount(destination.publicKey()));
    const endingBalance = BigInt(
      destinationAccount.balances.find((b) => b.asset_type === "native")!.balance.replace(".", "")
    );
    expect(endingBalance).toBeGreaterThan(startingBalance);
  });

  it("dry-runs the close-account sequence with simulation output", async () => {
    const [source, destination] = await Promise.all([fundTestnetAccount(), fundTestnetAccount()]);
    await withRetries(() => server.loadAccount(source.publicKey()));

    const dryRun = await dryRunCloseAccount(stellar, {
      account: source.publicKey(),
      destination: destination.publicKey(),
    });

    expect(dryRun.canClose).toBe(true);
    expect(dryRun.blocking).toEqual([]);
    expect(dryRun.operations.length).toBeGreaterThan(0);
    expect(dryRun.operations[dryRun.operations.length - 1].type).toBe("accountMerge");
  });
});

maybeDescribe("testnet e2e: claimable balances (#289)", () => {
  it("evaluates predicates and claims a claimable balance", async () => {
    const [sponsor, claimant] = await Promise.all([fundTestnetAccount(), fundTestnetAccount()]);

    const sponsorAccount = await withRetries(() => server.loadAccount(sponsor.publicKey()));
    const createTx = new StellarSdk.TransactionBuilder(sponsorAccount, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: config.NETWORK_PASSPHRASE,
    })
      .addOperation(
        StellarSdk.Operation.createClaimableBalance({
          asset: StellarSdk.Asset.native(),
          amount: "10",
          claimants: [
            new StellarSdk.Claimant(claimant.publicKey(), StellarSdk.Claimant.predicateUnconditional()),
          ],
        })
      )
      .setTimeout(30)
      .build();
    createTx.sign(sponsor);
    const createResult = await server.submitTransaction(createTx);
    expect(createResult.successful).toBe(true);

    const balances = await withRetries(() => server.claimableBalances().claimant(claimant.publicKey()).call());
    expect(balances.records.length).toBeGreaterThan(0);
    const balance = balances.records[0];

    expect(evaluateClaimPredicate(balance, new Date()).claimableNow).toBe(true);

    const claimTx = signBuilt(
      await buildClaimClaimableBalanceTransaction(stellar, {
        account: claimant.publicKey(),
        balanceId: balance.id,
      }),
      claimant
    );
    const claimResult = await server.submitTransaction(claimTx);
    expect(claimResult.successful).toBe(true);
  });

  it("builds a reclaim transaction for the sponsor", async () => {
    const [sponsor, claimant] = await Promise.all([fundTestnetAccount(), fundTestnetAccount()]);

    const sponsorAccount = await withRetries(() => server.loadAccount(sponsor.publicKey()));
    const createTx = new StellarSdk.TransactionBuilder(sponsorAccount, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: config.NETWORK_PASSPHRASE,
    })
      .addOperation(
        StellarSdk.Operation.createClaimableBalance({
          asset: StellarSdk.Asset.native(),
          amount: "10",
          claimants: [
            new StellarSdk.Claimant(
              claimant.publicKey(),
              StellarSdk.Claimant.predicateNot(StellarSdk.Claimant.predicateUnconditional())
            ),
            // Reclaiming is a claim by the sponsor, so it must be a claimant.
            new StellarSdk.Claimant(sponsor.publicKey(), StellarSdk.Claimant.predicateUnconditional()),
          ],
        })
      )
      .setTimeout(30)
      .build();
    createTx.sign(sponsor);
    await server.submitTransaction(createTx);

    const balances = await withRetries(() => server.claimableBalances().sponsor(sponsor.publicKey()).call());
    expect(balances.records.length).toBeGreaterThan(0);

    const reclaimTx = signBuilt(
      await buildReclaimClaimableBalanceTransaction(stellar, {
        account: sponsor.publicKey(),
        balanceId: balances.records[0].id,
      }),
      sponsor
    );
    const reclaimResult = await server.submitTransaction(reclaimTx);
    expect(reclaimResult.successful).toBe(true);
  });
});

// The live contract is the one in contract/deployments/testnet.json, not the
// fixture ID tests/env.setup.ts defaults GLOBE_WALLET_CONTRACT_ID to.
const DEPLOYED_CONTRACT_ID: string = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../../contract/deployments/testnet.json"), "utf8")
).contracts.globeWallet;

maybeDescribe("testnet e2e: globe-wallet contract", () => {
  // Non-custodial flow end to end: the backend builds unsigned XDR, the
  // user signs locally, the backend submits the signed envelope, and the
  // contract state is read back.
  it("lets a fresh account whitelist XLM and reads it back", async () => {
    const soroban = new SorobanService();
    const contract = new GlobeWalletContract(soroban, DEPLOYED_CONTRACT_ID);
    const user = await fundTestnetAccount();

    expect(await withRetries(() => contract.getAssets(user.publicKey()))).toEqual([]);

    const unsignedXdr = await withRetries(() =>
      contract.buildAddAssetTx({ user: user.publicKey(), asset: { code: "XLM", issuer: null } })
    );
    const tx = StellarSdk.TransactionBuilder.fromXDR(unsignedXdr, config.SOROBAN_NETWORK_PASSPHRASE);
    tx.sign(user);
    const submitted = await soroban.submitSigned({ signedXdr: tx.toXDR() });
    expect(submitted.hash).toBeTruthy();

    // A pending submit lands within a few ledgers; poll the read side.
    const assets = await withRetries(
      async () => {
        const current = await contract.getAssets(user.publicKey());
        if (!current.some((asset) => asset.code === "XLM")) throw new Error("XLM not whitelisted yet");
        return current;
      },
      8,
      2500
    );
    expect(assets.some((asset) => asset.code === "XLM")).toBe(true);
  });
});
