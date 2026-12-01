import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import type { PreparedInvocation } from "@/lib/api/endpoints/contract";
import { renderWithProviders } from "@/test/render";
import { ContractUpgradeCard, isWasmHash } from "./ContractUpgradeCard";

vi.setConfig({ testTimeout: 20_000 });

const G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const HASH = "ab".repeat(32);
const signTransaction = vi.fn(async (xdr: string, _opts?: unknown) => `signed:${xdr}`);
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ account: G, wallet: { signTransaction } }) }));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api.contract, "submit").mockResolvedValue({ hash: "h", successful: true });
});

describe("ContractUpgradeCard", () => {
  it("validates and proposes an upgrade", async () => {
    const build = vi.spyOn(api.contract, "buildProposeUpgrade").mockResolvedValue({ xdr: "TX" } as PreparedInvocation);
    renderWithProviders(<ContractUpgradeCard account={G} pending={null} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Propose upgrade" }));
    expect(screen.getByText(/64-character hex hash/)).toBeInTheDocument();

    await user.click(screen.getByLabelText("WASM hash"));
    await user.paste(HASH.toUpperCase());
    const delay = screen.getByLabelText("Delay (hours)");
    await user.clear(delay);
    await user.type(delay, "12");
    await user.click(screen.getByRole("button", { name: "Propose upgrade" }));
    expect(screen.getByText("Use a delay of at least 24 hours.")).toBeInTheDocument();

    await user.clear(delay);
    await user.type(delay, "48");
    await user.click(screen.getByRole("button", { name: "Propose upgrade" }));
    await waitFor(() => expect(build).toHaveBeenCalledWith(G, HASH, 34560));
    expect(await screen.findByText("Upgrade proposed")).toBeInTheDocument();
  });

  it("executes a queued upgrade once its timelock passed", async () => {
    const build = vi.spyOn(api.contract, "buildExecuteUpgrade").mockResolvedValue({ xdr: "TX" } as PreparedInvocation);
    renderWithProviders(
      <ContractUpgradeCard account={G} pending={{ wasmHash: HASH, proposedBy: G, readyAtLedger: 5, executableAt: new Date(Date.now() - 1000).toISOString() }} />,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Execute upgrade" }));
    await waitFor(() => expect(build).toHaveBeenCalledWith(G, HASH));
    expect(await screen.findByText("Contract upgraded")).toBeInTheDocument();
  });

  it("keeps execute disabled during the timelock", () => {
    renderWithProviders(
      <ContractUpgradeCard
        account={G}
        pending={{ wasmHash: HASH, proposedBy: G, readyAtLedger: 5, executableAt: new Date(Date.now() + 3600_000 + 30_000).toISOString() }}
      />,
    );
    expect(screen.getByRole("button", { name: "Execute upgrade" })).toBeDisabled();
    expect(screen.getByText("1h 00m")).toBeInTheDocument();
  });

  it("recognises WASM hashes", () => {
    expect(isWasmHash(HASH)).toBe(true);
    expect(isWasmHash("xyz")).toBe(false);
  });
});
