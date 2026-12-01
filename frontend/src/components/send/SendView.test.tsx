import { Account, MuxedAccount } from "@stellar/stellar-sdk";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { networkPassphrase } from "@/lib/stellar/network";
import { WalletError } from "@/lib/wallet/types";
import { contactsKey } from "@/lib/contacts";
import { renderWithProviders } from "@/test/render";
import { SendView } from "./SendView";

// Full multi-step flows: give them more than the default 5 s.
vi.setConfig({ testTimeout: 20_000 });

const G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const DEST = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";
const MUXED = new MuxedAccount(new Account(DEST, "0"), "42").accountId();
const signTransaction = vi.fn();

vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ account: G, wallet: { signTransaction } }) }));
const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/lib/stellar/feeBump", () => ({
  needsFeeBump: () => false,
  buildFeeBump: () => "BUMP",
  feePerOperation: () => 100n,
  feeBumpTotal: () => 2000n,
}));

const build = {
  xdr: "UNSIGNED",
  networkPassphrase: networkPassphrase(),
  fee: "100",
  sequence: "1",
  timeBounds: { minTime: "0", maxTime: "0" },
  expiresAt: null,
  operationType: "payment" as const,
};

beforeEach(() => {
  vi.spyOn(api.account, "reserves").mockResolvedValue({
    reserves: {
      baseReserve: "0.5",
      subentryCount: 0,
      numSponsoring: 0,
      numSponsored: 0,
      minimumBalance: "1",
      sellingLiabilities: "0",
      spendable: "99",
    },
    balances: [{ asset_type: "native", balance: "100", spendable: "99" }],
  });
  vi.spyOn(api.config, "fees").mockResolvedValue({
    low: { stroops: "100", xlm: "0.00001" },
    normal: { stroops: "100", xlm: "0.00001" },
    high: { stroops: "1000", xlm: "0.0001" },
    ledgerCapacityUsage: "0.1",
    source: "horizon",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  signTransaction.mockReset();
});

async function fillForm(amount = "10", to = DEST) {
  renderWithProviders(<SendView />);
  // Paste the long address: typing 56 characters one by one is slow on busy CI machines.
  await userEvent.click(await screen.findByLabelText("Recipient"));
  await userEvent.paste(to);
  await userEvent.type(screen.getByLabelText("Amount"), amount);
  await userEvent.type(screen.getByLabelText("Memo (optional)"), "rent");
}

describe("SendView", () => {
  it("fills recipient and text memo from a saved contact, and warns about id memos", async () => {
    const contact = (id: string, name: string, memoType: string, memo: string) => ({
      id, name, address: DEST, memoType, memo, note: "", createdAt: "", updatedAt: "",
    });
    window.localStorage.setItem(
      contactsKey(G),
      JSON.stringify([contact("1", "Landlord", "text", "rent"), contact("2", "Exchange", "id", "123")]),
    );
    renderWithProviders(<SendView />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Contacts" }));
    await user.click(await screen.findByRole("button", { name: /Landlord/ }));
    expect(screen.getByLabelText("Recipient")).toHaveValue(DEST);
    expect(screen.getByLabelText("Memo (optional)")).toHaveValue("rent");

    await user.click(screen.getByRole("button", { name: "Contacts" }));
    await user.click(await screen.findByRole("button", { name: /Exchange/ }));
    expect(screen.getByLabelText("Memo (optional)")).toHaveValue("");
    expect(await screen.findByText("Exchange needs an ID memo")).toBeInTheDocument();
    window.localStorage.clear();
  });

  it("fills the recipient from a scanned QR code and opens scanned payment requests", async () => {
    renderWithProviders(<SendView />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Scan QR" }));
    // jsdom has no camera, so the scanner offers the paste fallback.
    await user.click(await screen.findByLabelText("Or paste the code"));
    await user.paste(`stellar:${DEST}`);
    await user.click(screen.getByRole("button", { name: "Use" }));
    expect(screen.getByLabelText("Recipient")).toHaveValue(DEST);

    await user.click(screen.getByRole("button", { name: "Scan QR" }));
    await user.click(await screen.findByLabelText("Or paste the code"));
    await user.paste(`web+stellar:pay?destination=${DEST}&amount=2`);
    await user.click(screen.getByRole("button", { name: "Use" }));
    expect(push).toHaveBeenCalledWith(`/pay?uri=${encodeURIComponent(`web+stellar:pay?destination=${DEST}&amount=2`)}`);
  });

  it("validates before calling the backend", async () => {
    const precheck = vi.spyOn(api.wallet, "precheck");
    renderWithProviders(<SendView />);
    await userEvent.click(await screen.findByRole("button", { name: "Review" }));
    expect(screen.getByText("Enter a recipient.")).toBeInTheDocument();
    expect(screen.getByText("Enter an amount.")).toBeInTheDocument();
    expect(precheck).not.toHaveBeenCalled();
  });

  it("caps the amount at the spendable balance minus the fee", async () => {
    await fillForm("99");
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(screen.getByText("You can send at most 98.99999 XLM.")).toBeInTheDocument();
  });

  it("prechecks, builds, signs, submits and shows the result", async () => {
    const precheck = vi
      .spyOn(api.wallet, "precheck")
      .mockResolvedValue({ warnings: [], blocking: false, operationType: "payment", spendable: "99" });
    const buildSend = vi.spyOn(api.wallet, "buildSend").mockResolvedValue(build);
    const submit = vi.spyOn(api.wallet, "submit").mockResolvedValue({ hash: "f".repeat(64), ledger: 9, successful: true });
    signTransaction.mockResolvedValue("SIGNED");

    await fillForm();
    await userEvent.click(screen.getByRole("button", { name: "Review" }));

    expect(await screen.findByText("Review payment")).toBeInTheDocument();
    // Focus follows the step for keyboard and screen-reader users.
    expect(screen.getByRole("group", { name: "Review payment" })).toHaveFocus();
    expect(precheck).toHaveBeenCalledWith({ sourcePublicKey: G, destinationPublicKey: DEST, amount: "10", asset: "XLM", memo: "rent" });
    expect(buildSend).toHaveBeenCalledWith({ sourcePublicKey: G, destinationPublicKey: DEST, amount: "10", asset: "XLM", memo: "rent" });

    await userEvent.click(screen.getByRole("button", { name: "Sign and send" }));
    expect(await screen.findByText("Payment sent")).toBeInTheDocument();
    expect(signTransaction).toHaveBeenCalledWith("UNSIGNED", expect.objectContaining({ address: G }));
    expect(submit).toHaveBeenCalledWith("SIGNED", { idempotencyKey: expect.any(String) });
    expect(screen.getByRole("link", { name: /View on explorer/ })).toBeInTheDocument();
  });

  it("does not build when the precheck is blocking", async () => {
    vi.spyOn(api.wallet, "precheck").mockResolvedValue({
      warnings: [{ code: "DESTINATION_NOT_FUNDED", message: "Destination account does not exist.", blocking: true }],
      blocking: true,
      operationType: "payment",
      spendable: "99",
    });
    const buildSend = vi.spyOn(api.wallet, "buildSend");

    await fillForm("0.5");
    await userEvent.click(screen.getByRole("button", { name: "Review" }));

    expect(await screen.findByText("Destination account does not exist.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign and send" })).toBeDisabled();
    expect(buildSend).not.toHaveBeenCalled();
  });

  it("stays on the review step when the user declines in the wallet", async () => {
    vi.spyOn(api.wallet, "precheck").mockResolvedValue({ warnings: [], blocking: false, operationType: "payment", spendable: "99" });
    vi.spyOn(api.wallet, "buildSend").mockResolvedValue(build);
    const submit = vi.spyOn(api.wallet, "submit");
    signTransaction.mockRejectedValue(new WalletError("USER_REJECTED", "declined"));

    await fillForm();
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    await userEvent.click(await screen.findByRole("button", { name: "Sign and send" }));

    await waitFor(() => expect(signTransaction).toHaveBeenCalled());
    expect(screen.getByText("Review payment")).toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });

  it("offers to speed up a submission the network didn't confirm in time", async () => {
    vi.spyOn(api.config, "flags").mockResolvedValue({ multisig: true, feeBump: true, pathPayments: true, recovery: false, priceOracle: false });
    vi.spyOn(api.wallet, "precheck").mockResolvedValue({ warnings: [], blocking: false, operationType: "payment", spendable: "99" });
    vi.spyOn(api.wallet, "buildSend").mockResolvedValue(build);
    vi.spyOn(api.wallet, "submit").mockResolvedValue({ hash: "e".repeat(64), status: "pending" });
    const sponsor = vi.spyOn(api.wallet, "sponsorFee").mockResolvedValue({ hash: "d".repeat(64), successful: true });
    signTransaction.mockResolvedValue("SIGNED");

    await fillForm();
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    await userEvent.click(await screen.findByRole("button", { name: "Sign and send" }));

    expect(await screen.findByText("Waiting for the network")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Let GlobeWallet pay the fee" }));
    expect(sponsor).toHaveBeenCalledWith(G, "SIGNED");
    expect(await screen.findByText("Payment sent")).toBeInTheDocument();
  });

  it("pays a muxed address while prechecking its base account", async () => {
    vi.spyOn(api.resolve, "resolve").mockResolvedValue({ type: "muxed", accountId: DEST, muxedId: "42", muxedAddress: MUXED });
    const precheck = vi
      .spyOn(api.wallet, "precheck")
      .mockResolvedValue({ warnings: [], blocking: false, operationType: "payment", spendable: "99" });
    const buildSend = vi.spyOn(api.wallet, "buildSend").mockResolvedValue(build);

    await fillForm("10", MUXED);
    expect(await screen.findByText("Muxed address for sub-account 42.", undefined, { timeout: 10_000 })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Review" }));

    await screen.findByText("Review payment", undefined, { timeout: 10_000 });
    expect(precheck).toHaveBeenCalledWith(expect.objectContaining({ destinationPublicKey: DEST }));
    expect(buildSend).toHaveBeenCalledWith(expect.objectContaining({ destinationPublicKey: MUXED }));
  });

  it("refuses federation records that need an id memo", async () => {
    vi.spyOn(api.resolve, "resolve").mockResolvedValue({ type: "federation", accountId: DEST, memo: "123", memoType: "id" });
    const precheck = vi.spyOn(api.wallet, "precheck");

    renderWithProviders(<SendView />);
    await userEvent.click(await screen.findByLabelText("Recipient"));
    await userEvent.paste("exchange*example.com");
    await userEvent.type(screen.getByLabelText("Amount"), "5");
    await screen.findByText(/Resolves to/, undefined, { timeout: 10_000 });
    await userEvent.click(screen.getByRole("button", { name: "Review" }));

    expect(screen.getByText(/asks for a memo ID \(123\)/)).toBeInTheDocument();
    expect(precheck).not.toHaveBeenCalled();
  });
});
