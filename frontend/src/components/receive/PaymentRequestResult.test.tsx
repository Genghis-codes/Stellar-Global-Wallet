import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PaymentRequestResult, paymentRequestLink } from "./PaymentRequestResult";

const URI = "web+stellar:pay?destination=GABC&amount=1";

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "share");
});

describe("PaymentRequestResult", () => {
  it("offers the system share sheet when the browser has one", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    render(<PaymentRequestResult uri={URI} />);

    await userEvent.click(screen.getByRole("button", { name: "Share link" }));
    expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: paymentRequestLink(URI) }));
  });

  it("hides sharing without the Web Share API", () => {
    render(<PaymentRequestResult uri={URI} />);
    expect(screen.queryByRole("button", { name: "Share link" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy payment link" })).toBeInTheDocument();
  });
});
