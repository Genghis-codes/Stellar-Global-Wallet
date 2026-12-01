import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import type { PreparedInvocation, SpendAllowance } from "@/lib/api/endpoints/contract";
import { renderWithProviders } from "@/test/render";
import { SpendLimitsView } from "./SpendLimitsView";

const G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const signTransaction = vi.fn(async (xdr: string, _opts?: unknown) => `signed:${xdr}`);
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ account: G, wallet: { signTransaction } }) }));

const usdc: SpendAllowance = {
  assetCode: "USDC",
  unlimited: false,
  limit: "1000000000",
  spent: "0",
  remaining: "1000000000",
  windowStartsAt: "2026-11-26T00:00:00.000Z",
  windowResetsAt: "2026-11-26T00:00:00.000Z",
  nextRefillAt: null,
};

const queued = () => ({
  assetCode: "USDC",
  tokenId: "CUSDC",
  pending: { limit: "500.0000000", limitStroops: "5000000000", unlimited: false, effectiveAt: new Date(Date.now() + 3 * 3600_000 + 30_000).toISOString() },
});

beforeEach(() => vi.restoreAllMocks());

describe("pending spend-limit increases", () => {
  it("reads the queued increase from the contract and cancels it", async () => {
    vi.spyOn(api.contract, "spendAllowances").mockResolvedValue([usdc]);
    const read = vi
      .spyOn(api.contract, "pendingSpendLimit")
      .mockResolvedValueOnce(queued())
      .mockResolvedValue({ ...queued(), pending: null });
    const build = vi
      .spyOn(api.contract, "buildCancelSpendLimit")
      .mockResolvedValue({ xdr: "TX", networkPassphrase: "Test SDF Network ; September 2015" } as PreparedInvocation);
    vi.spyOn(api.contract, "submit").mockResolvedValue({ hash: "h", successful: true });
    renderWithProviders(<SpendLimitsView />);
    expect(await screen.findByText("USDC: 100 USDC → 500 USDC")).toBeInTheDocument();
    expect(screen.getByText("3h 00m")).toBeInTheDocument();
    expect(read).toHaveBeenCalledWith(G, "USDC", undefined, expect.anything());
    await userEvent.setup().click(screen.getByRole("button", { name: "Cancel increase" }));
    await waitFor(() => expect(build).toHaveBeenCalledWith(G, G, "USDC"));
    expect(await screen.findByText("Increase cancelled")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Pending increases")).not.toBeInTheDocument());
  });

  it("shows an unlimited increase", async () => {
    vi.spyOn(api.contract, "spendAllowances").mockResolvedValue([usdc]);
    vi.spyOn(api.contract, "pendingSpendLimit").mockResolvedValue({
      ...queued(),
      pending: { ...queued().pending, limit: "0", limitStroops: "0", unlimited: true },
    });
    renderWithProviders(<SpendLimitsView />);
    expect(await screen.findByText("USDC: 100 USDC → unlimited")).toBeInTheDocument();
  });

  it("shows nothing when no increase is queued", async () => {
    vi.spyOn(api.contract, "spendAllowances").mockResolvedValue([usdc]);
    vi.spyOn(api.contract, "pendingSpendLimit").mockResolvedValue({ ...queued(), pending: null });
    renderWithProviders(<SpendLimitsView />);
    await screen.findByRole("heading", { name: "USDC" });
    expect(screen.queryByText("Pending increases")).not.toBeInTheDocument();
  });
});
