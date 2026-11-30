import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/api/errors";
import type { PaymentHistoryItem } from "@/lib/api/endpoints/account";
import { contactsKey } from "@/lib/contacts";
import { renderWithProviders } from "@/test/render";
import { InsightsView } from "./InsightsView";
import { barPath, monthLabel, niceMax } from "./MonthlyFlowChart";

const ME = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const OTHER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

// user-event flows are slow on loaded CI machines; the default 5 s is too tight.
vi.setConfig({ testTimeout: 20_000 });

vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ account: ME }) }));

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
const pay = (id: string, partial: Partial<PaymentHistoryItem> = {}): PaymentHistoryItem => ({
  id,
  type: "payment",
  transactionHash: id,
  createdAt: daysAgo(2),
  from: OTHER,
  to: ME,
  amount: "5",
  assetType: "native",
  flags: [],
  ...partial,
});

beforeEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("InsightsView", () => {
  it("summarises payments and names counterparties from contacts", async () => {
    window.localStorage.setItem(
      contactsKey(ME),
      JSON.stringify([{ id: "1", name: "Alice", address: OTHER, memoType: "none", memo: "", note: "", createdAt: "", updatedAt: "" }]),
    );
    vi.spyOn(api.account, "payments").mockResolvedValue({
      items: [pay("a"), pay("b", { from: ME, to: OTHER, amount: "1.5" })],
      nextCursor: null,
      hasMore: false,
    });
    renderWithProviders(<InsightsView />);

    expect(await screen.findByText("Net")).toBeInTheDocument();
    expect(screen.getByText("2 payments")).toBeInTheDocument();
    const parties = screen.getByRole("list", { name: "Top counterparties" });
    expect(within(parties).getByText("Alice")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /Sent and received XLM per month/ })).toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole("button", { name: "Show table" }));
    expect(screen.getByRole("table")).toHaveTextContent("1.5");
  });

  it("pages back until the range is covered", async () => {
    const payments = vi
      .spyOn(api.account, "payments")
      .mockResolvedValueOnce({ items: [pay("new")], nextCursor: "c1", hasMore: true })
      .mockResolvedValueOnce({ items: [pay("old", { createdAt: daysAgo(200) })], nextCursor: "c2", hasMore: true });
    renderWithProviders(<InsightsView />);

    await waitFor(() => expect(payments).toHaveBeenCalledTimes(2));
    expect(payments.mock.calls[1]![1]).toMatchObject({ cursor: "c1" });
    expect(await screen.findByText("1 payments")).toBeInTheDocument();
    expect(screen.queryByText(/Loading older payments/)).not.toBeInTheDocument();
  });

  it("switches range and shows the empty state", async () => {
    vi.spyOn(api.account, "payments").mockResolvedValue({
      items: [pay("old", { createdAt: daysAgo(60) })],
      nextCursor: null,
      hasMore: false,
    });
    renderWithProviders(<InsightsView />);
    expect(await screen.findByText("1 payments")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "30 days" }));
    expect(screen.getByText("No payments in this period")).toBeInTheDocument();
  });

  it("shows a retryable error", async () => {
    vi.spyOn(api.account, "payments").mockRejectedValue(new ApiError("boom", { status: 500, code: "INTERNAL_ERROR" }));
    renderWithProviders(<InsightsView />);
    expect(await screen.findByText("Couldn't load your payments")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });
});

describe("chart helpers", () => {
  it("rounds axis maxima and labels months", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(13)).toBe(20);
    expect(niceMax(420)).toBe(500);
    expect(niceMax(0.07)).toBeCloseTo(0.1);
    expect(monthLabel("2026-01")).toBe("Jan");
    expect(monthLabel("2026-12", "long")).toBe("December 2026");
  });

  it("draws bars anchored to the baseline", () => {
    expect(barPath(10, 100, 8, 50)).toBe("M10,100 V54 Q10,50 14,50 H14 Q18,50 18,54 V100 Z");
  });
});
