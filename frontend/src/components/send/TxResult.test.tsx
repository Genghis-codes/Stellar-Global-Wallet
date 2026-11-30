import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/api/errors";
import type { TransactionStatusRecord } from "@/lib/api/endpoints/transactions";
import { renderWithProviders } from "@/test/render";
import { WalletError } from "@/lib/wallet/types";
import { TxResult, trackedOutcome } from "./TxResult";
import { describeTxError } from "./txErrors";

// user-event flows are slow on loaded CI machines; the default 5 s is too tight.
vi.setConfig({ testTimeout: 20_000 });

const HASH = "a".repeat(64);
const record = (partial: Partial<TransactionStatusRecord>): TransactionStatusRecord => ({
  hash: HASH,
  accountId: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
  status: "pending",
  createdAt: "2026-11-30T00:00:00Z",
  updatedAt: "2026-11-30T00:00:00Z",
  ...partial,
});

describe("TxResult", () => {
  it("shows success with an explorer link", async () => {
    const onDone = vi.fn();
    render(<TxResult status="success" hash={HASH} title="Payment sent" summary="10 XLM to bob" onDone={onDone} />);
    expect(screen.getByRole("status")).toHaveTextContent("Payment sent");
    expect(screen.getByRole("link", { name: /View on explorer/ })).toHaveAttribute("href", expect.stringContaining(`/tx/${HASH}`));
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onDone).toHaveBeenCalled();
  });

  it("explains a pending (timed-out) submission when tracking is unavailable", async () => {
    vi.spyOn(api.transactions, "status").mockRejectedValue(new ApiError("off", { status: 503, code: "SERVICE_UNAVAILABLE" }));
    renderWithProviders(<TxResult status="pending" hash={HASH} />);
    expect(screen.getByText(/may still land/)).toBeInTheDocument();
  });

  it("follows the submission tracker until the network decides", async () => {
    const status = vi
      .spyOn(api.transactions, "status")
      .mockResolvedValueOnce(record({ status: "pending" }))
      .mockResolvedValue(record({ status: "success", ledger: 7 }));
    const speedUp = <button type="button">Speed up</button>;
    renderWithProviders(<TxResult status="pending" hash={HASH} successTitle="Payment sent" actions={speedUp} />);

    expect(await screen.findByText(/checking every few seconds/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Speed up" })).toBeInTheDocument();
    expect(await screen.findByText("Payment sent", {}, { timeout: 10_000 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Speed up" })).not.toBeInTheDocument();
    expect(status).toHaveBeenCalledWith(HASH, expect.anything());
  });

  it("turns a tracked failure into an error with a retry", async () => {
    vi.spyOn(api.transactions, "status").mockResolvedValue(record({ status: "failed", errorMessage: "op_underfunded" }));
    const onRetry = vi.fn();
    renderWithProviders(<TxResult status="pending" hash={HASH} onRetry={onRetry} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("op_underfunded");
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("announces failures and offers a retry", async () => {
    const onRetry = vi.fn();
    render(<TxResult status="failed" error="tx_insufficient_balance" onRetry={onRetry} />);
    expect(screen.getByRole("alert")).toHaveTextContent("tx_insufficient_balance");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalled();
  });
});

describe("trackedOutcome", () => {
  it("maps tracker statuses to result states", () => {
    expect(trackedOutcome(undefined)).toBeNull();
    expect(trackedOutcome(record({ status: "pending" }))).toBeNull();
    expect(trackedOutcome(record({ status: "unknown" }))).toBeNull();
    expect(trackedOutcome(record({ status: "success" }))).toEqual({ status: "success" });
    expect(trackedOutcome(record({ status: "expired" }))?.error).toMatch(/expired/);
    expect(trackedOutcome(record({ status: "failed" }))?.error).toMatch(/rejected/);
  });
});

describe("describeTxError", () => {
  it("is silent when the user declined in the wallet", () => {
    expect(describeTxError(new WalletError("USER_REJECTED", "declined"))).toBeNull();
  });

  it("describes wallet and API failures", () => {
    expect(describeTxError(new WalletError("NOT_INSTALLED", ""))).toMatch(/Freighter isn't available/);
    expect(describeTxError(new ApiError("Transaction expired", { status: 400, code: "TX_EXPIRED" }))).toBe("Transaction expired");
  });
});
