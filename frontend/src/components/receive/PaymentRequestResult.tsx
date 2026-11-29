"use client";

import { useSyncExternalStore } from "react";
import { Button } from "@/components/ui/Button";
import { CopyButton } from "@/components/ui/CopyButton";
import { QrCode } from "./QrCode";

/** In-app landing page for a SEP-7 URI. */
export function paymentRequestLink(uri: string, origin = typeof window === "undefined" ? "" : window.location.origin): string {
  return `${origin}/pay?uri=${encodeURIComponent(uri)}`;
}

const noSubscribe = () => () => {};

/** Web Share API support (mobile browsers); false during SSR. */
function useCanShare(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => typeof navigator.share === "function",
    () => false,
  );
}

/** A created payment request: QR of the SEP-7 URI, plus the URI and a GlobeWallet link to copy. */
export function PaymentRequestResult({ uri }: { uri: string }) {
  const link = paymentRequestLink(uri);
  const canShare = useCanShare();

  function share() {
    // Dismissing the share sheet rejects; nothing to report.
    navigator.share({ title: "Payment request", text: "Pay me on Stellar", url: link }).catch(() => {});
  }
  return (
    <div className="flex flex-col items-center gap-4 rounded-lg border border-border p-4 sm:flex-row sm:items-start" aria-live="polite">
      <QrCode value={uri} size={160} label="Payment request QR code" />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div>
          <p className="text-xs font-medium text-fg-muted">Payment link</p>
          <div className="flex items-center gap-1">
            <a href={link} className="truncate text-sm text-primary hover:underline">
              {link}
            </a>
            <CopyButton value={link} label="Copy payment link" />
          </div>
        </div>
        <div>
          <p className="text-xs font-medium text-fg-muted">SEP-7 URI (for other Stellar wallets)</p>
          <div className="flex items-center gap-1">
            <code className="truncate text-xs text-fg">{uri}</code>
            <CopyButton value={uri} label="Copy SEP-7 URI" />
          </div>
        </div>
        {canShare && (
          <div>
            <Button size="sm" variant="secondary" onClick={share}>
              Share link
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
