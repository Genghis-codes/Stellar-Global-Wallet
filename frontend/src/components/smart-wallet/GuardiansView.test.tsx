import { beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 20_000 });
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import type { PreparedInvocation, RecoveryState } from "@/lib/api/endpoints/contract";
import { renderWithProviders } from "@/test/render";
import { GuardiansView } from "./GuardiansView";

const ADMIN = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const G1 = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const G2 = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";
const signTransaction = vi.fn(async (xdr: string, _opts?: unknown) => `signed:${xdr}`);
const auth = { account: ADMIN };
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ account: auth.account, wallet: { signTransaction } }) }));

const state: RecoveryState = {
  guardians: [G1, G2],
  guardianCount: 2,
  config: { threshold: 2, delayInLedgers: 17280 },
  configured: true,
  proposal: null,
};

beforeEach(() => {
  vi.restoreAllMocks();
  auth.account = ADMIN;
  vi.spyOn(api.contract, "admin").mockResolvedValue({ admin: ADMIN, pendingAdmin: null });
  vi.spyOn(api.contract, "pendingGuardianChange").mockResolvedValue(null);
});

const prepared = { xdr: "TX" } as PreparedInvocation;

describe("GuardiansView: queued guardian changes", () => {
  it("applies a ready change", async () => {
    vi.spyOn(api.contract, "recovery").mockResolvedValue(state);
    vi.spyOn(api.contract, "pendingGuardianChange").mockResolvedValue({
      guardian: G2, add: false, readyAtLedger: 10, readyAt: new Date(Date.now() - 1000).toISOString(),
    });
    const apply = vi.spyOn(api.contract, "buildApplyGuardianChange").mockResolvedValue(prepared);
    vi.spyOn(api.contract, "submit").mockResolvedValue({ hash: "h", successful: true });
    renderWithProviders(<GuardiansView />);
    expect(await screen.findByText("Guardian removal queued")).toBeInTheDocument();
    expect(screen.getByText("Ready to apply.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add guardian" })).toBeDisabled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Apply change" }));
    await waitFor(() => expect(apply).toHaveBeenCalledWith(ADMIN));
    expect(await screen.findByText("Guardian change applied")).toBeInTheDocument();
  });

  it("waits out the delay and lets the admin cancel", async () => {
    vi.spyOn(api.contract, "recovery").mockResolvedValue(state);
    vi.spyOn(api.contract, "pendingGuardianChange").mockResolvedValue({
      guardian: G1, add: true, readyAtLedger: 10, readyAt: new Date(Date.now() + 2 * 3600_000 + 30_000).toISOString(),
    });
    const cancel = vi.spyOn(api.contract, "buildCancelGuardianChange").mockResolvedValue(prepared);
    vi.spyOn(api.contract, "submit").mockResolvedValue({ hash: "h", successful: true });
    renderWithProviders(<GuardiansView />);
    expect(await screen.findByText("Guardian addition queued")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply change" })).toBeDisabled();
    expect(screen.getByText("2h 00m")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Cancel change" }));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith(ADMIN));
  });

  it("hides cancel from non-admins", async () => {
    auth.account = G1;
    vi.spyOn(api.contract, "recovery").mockResolvedValue(state);
    vi.spyOn(api.contract, "pendingGuardianChange").mockResolvedValue({ guardian: G2, add: true, readyAtLedger: 10, readyAt: null });
    renderWithProviders(<GuardiansView />);
    expect(await screen.findByText("Can be applied from ledger 10.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel change" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply change" })).toBeEnabled();
  });
});

describe("GuardiansView: recovery settings", () => {
  it("validates and saves the threshold and delay", async () => {
    vi.spyOn(api.contract, "recovery").mockResolvedValue(state);
    const build = vi.spyOn(api.contract, "buildSetRecoveryConfig").mockResolvedValue(prepared);
    vi.spyOn(api.contract, "submit").mockResolvedValue({ hash: "h", successful: true });
    renderWithProviders(<GuardiansView />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Change" }));
    const dialog = screen.getByRole("dialog", { name: "Recovery settings" });
    expect(within(dialog).getByLabelText("Delay (hours)")).toHaveValue("24");
    const threshold = within(dialog).getByLabelText("Approvals required");
    await user.clear(threshold);
    await user.type(threshold, "3");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(within(dialog).getByText("There are only 2 guardians.")).toBeInTheDocument();
    expect(build).not.toHaveBeenCalled();

    await user.clear(threshold);
    await user.type(threshold, "1");
    const delay = within(dialog).getByLabelText("Delay (hours)");
    await user.clear(delay);
    await user.type(delay, "48");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(build).toHaveBeenCalledWith(ADMIN, 1, 34560));
    expect(await screen.findByText("Recovery settings saved")).toBeInTheDocument();
  });

  it("offers setup on an unconfigured contract", async () => {
    vi.spyOn(api.contract, "recovery").mockResolvedValue({ ...state, config: null, configured: false });
    renderWithProviders(<GuardiansView />);
    expect(await screen.findByRole("button", { name: "Set up recovery" })).toBeInTheDocument();
  });
});

describe("GuardiansView", () => {
  it("shows the threshold, delay and guardians", async () => {
    vi.spyOn(api.contract, "recovery").mockResolvedValue(state);
    renderWithProviders(<GuardiansView />);
    expect(await screen.findByText("2 registered")).toBeInTheDocument();
    expect(screen.getByText(/of 2 guardians must approve/)).toHaveTextContent("1d 0h");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("explains an unconfigured contract", async () => {
    vi.spyOn(api.contract, "recovery").mockResolvedValue({ ...state, config: null, configured: false });
    renderWithProviders(<GuardiansView />);
    expect(await screen.findByText(/Recovery isn't configured/)).toBeInTheDocument();
  });

  it("lets the admin queue a new guardian", async () => {
    vi.spyOn(api.contract, "recovery").mockResolvedValue(state);
    const build = vi.spyOn(api.contract, "buildAddGuardian").mockResolvedValue({ xdr: "TX" } as PreparedInvocation);
    vi.spyOn(api.contract, "submit").mockResolvedValue({ hash: "h", successful: true });
    renderWithProviders(<GuardiansView />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add guardian" }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByLabelText("Guardian account"));
    await user.paste("GDQNY3PBOJOKYZSRMK2S7LHHGWZIUISD4QORETLMXEWXBI7KFZZMKTL3");
    expect(within(dialog).getByRole("status")).toHaveTextContent("queued");
    await user.click(within(dialog).getByRole("button", { name: "Add guardian" }));
    await waitFor(() => expect(build).toHaveBeenCalledWith(ADMIN, "GDQNY3PBOJOKYZSRMK2S7LHHGWZIUISD4QORETLMXEWXBI7KFZZMKTL3"));
    expect(await screen.findByText("Change queued")).toBeInTheDocument();
  });

  it("blocks removing a guardian below the threshold", async () => {
    vi.spyOn(api.contract, "recovery").mockResolvedValue(state);
    renderWithProviders(<GuardiansView />);
    await userEvent.setup().click(await screen.findByRole("button", { name: `Remove guardian ${G1}` }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("alert")).toHaveTextContent("at least 2 guardians must remain");
    expect(within(dialog).getByRole("button", { name: "Remove guardian" })).toBeDisabled();
  });

  it("hides management from non-admins", async () => {
    auth.account = G1;
    vi.spyOn(api.contract, "recovery").mockResolvedValue(state);
    renderWithProviders(<GuardiansView />);
    expect(await screen.findByText("Only the contract admin can add or remove guardians.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add guardian" })).not.toBeInTheDocument();
  });
});
