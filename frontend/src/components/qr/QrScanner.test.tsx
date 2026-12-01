import { describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "@/test/render";
import type { QrDetector } from "@/hooks/useQrScanner";
import { QrScanButton, QrScannerModal } from "./QrScanner";

vi.setConfig({ testTimeout: 20_000 });

const G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

function camera() {
  const stop = vi.fn();
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop }] }) as unknown as MediaStream);
  return { stop, mediaDevices: { getUserMedia } };
}

/** A detector that sees nothing for `misses` frames, then each value in turn. */
function detector(values: string[], misses = 1): () => QrDetector {
  let calls = 0;
  const instance: QrDetector = {
    detect: async () => {
      calls++;
      if (calls <= misses) return [];
      const value = values.shift();
      return value ? [{ rawValue: value }] : [];
    },
  };
  return () => instance;
}

describe("QrScannerModal", () => {
  it("reads an address from the camera, stops it and reports the result", async () => {
    const { stop, mediaDevices } = camera();
    const onResult = vi.fn();
    const onClose = vi.fn();
    renderWithProviders(
      <QrScannerModal open onClose={onClose} onResult={onResult} scannerOptions={{ createDetector: detector([G]), mediaDevices, intervalMs: 5 }} />,
    );
    await waitFor(() => expect(onResult).toHaveBeenCalledWith({ kind: "recipient", to: G }));
    expect(mediaDevices.getUserMedia).toHaveBeenCalledWith({ video: { facingMode: "environment" }, audio: false });
    expect(stop).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("explains an unusable code and scans again", async () => {
    const { mediaDevices } = camera();
    const onResult = vi.fn();
    renderWithProviders(
      <QrScannerModal
        open
        onClose={vi.fn()}
        onResult={onResult}
        scannerOptions={{ createDetector: detector(["https://example.com", `web+stellar:pay?destination=${G}`]), mediaDevices, intervalMs: 5 }}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("doesn't contain a Stellar address");
    await userEvent.setup().click(screen.getByRole("button", { name: "Scan again" }));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith({ kind: "pay-request", uri: `web+stellar:pay?destination=${G}` }));
  });

  it("falls back to pasting when the browser can't scan", async () => {
    const onResult = vi.fn();
    renderWithProviders(
      <QrScannerModal open onClose={vi.fn()} onResult={onResult} scannerOptions={{ createDetector: () => null, mediaDevices: null }} />,
    );
    expect(await screen.findByText(/can't scan QR codes/)).toBeInTheDocument();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Or paste the code"), G);
    await user.click(screen.getByRole("button", { name: "Use" }));
    expect(onResult).toHaveBeenCalledWith({ kind: "recipient", to: G });
  });

  it("tells the user when camera access is blocked", async () => {
    const mediaDevices = { getUserMedia: vi.fn(async () => Promise.reject(Object.assign(new Error("no"), { name: "NotAllowedError" }))) };
    renderWithProviders(
      <QrScannerModal open onClose={vi.fn()} onResult={vi.fn()} scannerOptions={{ createDetector: detector([]), mediaDevices }} />,
    );
    expect(await screen.findByText(/Camera access was blocked/)).toBeInTheDocument();
  });
});

describe("QrScanButton", () => {
  it("opens the scanner", async () => {
    renderWithProviders(<QrScanButton onResult={vi.fn()} scannerOptions={{ createDetector: () => null, mediaDevices: null }} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Scan QR" }));
    expect(await screen.findByRole("dialog", { name: "Scan a QR code" })).toBeInTheDocument();
  });
});
