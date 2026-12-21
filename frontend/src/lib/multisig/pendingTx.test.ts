// @vitest-environment node
import { Account, Asset, Keypair, Memo, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { PendingTxStatus } from "@/lib/api/endpoints/pendingTxs";
import { PENDING_STATUS, hasSigned, isOpen, signingProgress, summarizeTransaction } from "./pendingTx";

const source = Keypair.random();
const other = Keypair.random();
const issuer = Keypair.random();

function buildTx() {
  const tx = new TransactionBuilder(new Account(source.publicKey(), "41"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.payment({ destination: other.publicKey(), asset: Asset.native(), amount: "12.5" }))
    .addOperation(
      Operation.setOptions({
        signer: { ed25519PublicKey: other.publicKey(), weight: 0 },
        highThreshold: 2,
      }),
    )
    .addOperation(Operation.bumpSequence({ bumpTo: "100" }))
    .addMemo(Memo.text("rent"))
    .setTimeout(300)
    .build();
  tx.sign(source);
  return tx.toXDR();
}

describe("summarizeTransaction", () => {
  it("describes source, memo and each operation", () => {
    const summary = summarizeTransaction(buildTx(), Networks.TESTNET)!;
    expect(summary.source).toBe(source.publicKey());
    expect(summary.sequence).toBe("42");
    expect(summary.fee).toBe("300");
    expect(summary.memo).toBe("rent");
    expect(summary.signatureCount).toBe(1);
    expect(summary.operations.map((op) => op.description)).toEqual([
      `Pay 12.5000000 XLM to ${other.publicKey()}`,
      `Set options: remove signer ${other.publicKey()}, high threshold 2`,
      "Bump Sequence",
    ]);
  });

  it("summarizes createAccount, changeTrust, accountMerge, issued payments, and all setOptions fields", () => {
    const usdc = new Asset("USDC", issuer.publicKey());
    const tx = new TransactionBuilder(new Account(source.publicKey(), "99"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.payment({ destination: other.publicKey(), asset: usdc, amount: "2.5" }))
      .addOperation(Operation.createAccount({ destination: other.publicKey(), startingBalance: "5" }))
      .addOperation(Operation.changeTrust({ asset: usdc }))
      .addOperation(Operation.accountMerge({ destination: other.publicKey() }))
      .addOperation(
        Operation.setOptions({
          signer: { ed25519PublicKey: other.publicKey(), weight: 3 },
          masterWeight: 2,
          lowThreshold: 1,
          medThreshold: 2,
          highThreshold: 3,
        }),
      )
      .addOperation(Operation.setOptions({}))
      .addMemo(Memo.id("98765"))
      .setTimeout(60)
      .build();

    const summary = summarizeTransaction(tx.toXDR(), Networks.TESTNET)!;
    expect(summary.memo).toBe("98765");
    expect(summary.signatureCount).toBe(0);
    expect(summary.operations.map((op) => op.description)).toEqual([
      `Pay 2.5000000 USDC to ${other.publicKey()}`,
      `Create ${other.publicKey()} with 5.0000000 XLM`,
      "Change trust in USDC",
      `Merge account into ${other.publicKey()}`,
      `Set options: set signer ${other.publicKey()} weight 3, master weight 2, low threshold 1, medium threshold 2, high threshold 3`,
      "Set options",
    ]);
  });

  it("unwraps fee-bump transactions and handles hash / none memos", () => {
    const hashHex = "ab".repeat(32);
    const inner = new TransactionBuilder(new Account(source.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.payment({ destination: other.publicKey(), asset: Asset.native(), amount: "1" }))
      .addMemo(Memo.hash(hashHex))
      .setTimeout(60)
      .build();
    inner.sign(source);
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(other, "200", inner, Networks.TESTNET);
    feeBump.sign(other);

    const summary = summarizeTransaction(feeBump.toXDR(), Networks.TESTNET)!;
    expect(summary.source).toBe(source.publicKey());
    expect(summary.memo).toBe(hashHex);
    expect(summary.signatureCount).toBe(1);

    const noMemo = new TransactionBuilder(new Account(source.publicKey(), "2"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.bumpSequence({ bumpTo: "10" }))
      .setTimeout(60)
      .build();
    expect(summarizeTransaction(noMemo.toXDR(), Networks.TESTNET)!.memo).toBeNull();
  });

  it("returns null for junk XDR", () => {
    expect(summarizeTransaction("not-xdr", Networks.TESTNET)).toBeNull();
  });
});

describe("pending status helpers", () => {
  const tx = { status: "pending" as const, collectedSigners: [source.publicKey()], collectedWeight: 1, requiredWeight: 3 };

  it("labels every status", () => {
    const allStatuses: PendingTxStatus[] = ["pending", "ready", "submitted", "cancelled", "expired"];
    for (const status of allStatuses) {
      expect(PENDING_STATUS[status].label.length).toBeGreaterThan(0);
      expect(PENDING_STATUS[status].tone).toBeTruthy();
    }
    expect(PENDING_STATUS.ready).toEqual({ label: "Ready to submit", tone: "success" });
    expect(PENDING_STATUS.expired.tone).toBe("danger");
  });

  it.each<[PendingTxStatus, boolean]>([
    ["pending", true],
    ["ready", true],
    ["submitted", false],
    ["cancelled", false],
    ["expired", false],
  ])("isOpen(%s) === %s", (status, expected) => {
    expect(isOpen({ status })).toBe(expected);
  });

  it("tracks who signed", () => {
    expect(hasSigned(tx, source.publicKey())).toBe(true);
    expect(hasSigned(tx, other.publicKey())).toBe(false);
  });

  it.each([
    [0, 0, 100],
    [0, 3, 0],
    [1, 3, 33],
    [2, 3, 67],
    [3, 3, 100],
    [5, 2, 100],
    [255, 255, 100],
    [1, -1, 100],
  ])("signingProgress(%d / %d) === %d", (collectedWeight, requiredWeight, expected) => {
    expect(signingProgress({ collectedWeight, requiredWeight })).toBe(expected);
  });
});
