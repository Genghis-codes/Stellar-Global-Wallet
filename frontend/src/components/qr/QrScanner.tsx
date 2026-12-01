"use client";

import { useCallback, useState, type FormEvent } from "react";
import { CameraIcon } from "@/components/icons";
import { Button, Input, Modal, Spinner } from "@/components/ui";
import { useQrScanner, type QrScannerOptions } from "@/hooks/useQrScanner";
import { parseScan, type ScanResult } from "@/lib/qr/scan";

type Valid = Exclude<ScanResult, { kind: "invalid" }>;

export interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  /** A usable scan: a recipient address or a SEP-7 pay request. */
  onResult: (result: Valid) => void;
  /** Test seams forwarded to useQrScanner. */
  scannerOptions?: Pick<QrScannerOptions, "createDetector" | "mediaDevices" | "intervalMs">;
}

/** Camera QR reader with a "paste the code" fallback for browsers without BarcodeDetector. */
export function QrScannerModal({ open, onClose, onResult, scannerOptions }: QrScannerModalProps) {
  const [problem, setProblem] = useState<string | null>(null);
  const [pasted, setPasted] = useState("");

  const handle = useCallback(
    (text: string) => {
      const result = parseScan(text);
      if (result.kind === "invalid") {
        setProblem(result.reason);
        return;
      }
      setProblem(null);
      onResult(result);
      onClose();
    },
    [onResult, onClose],
  );

  // A rejected code pauses the camera; "Scan again" clears it and restarts.
  const { videoRef, status, error } = useQrScanner({ active: open && problem === null, onDetect: handle, ...scannerOptions });

  function submitPasted(event: FormEvent) {
    event.preventDefault();
    handle(pasted);
  }

  return (
    <Modal open={open} onClose={onClose} title="Scan a QR code" description="Point your camera at a Stellar address or payment request.">
      <div className="flex flex-col gap-4">
        <div className="relative aspect-square w-full overflow-hidden rounded-lg bg-surface-muted">
          <video ref={videoRef} className="h-full w-full object-cover" muted playsInline aria-label="Camera preview" />
          {(status === "starting" || status === "idle") && problem === null && (
            <div className="absolute inset-0 flex items-center justify-center">
              <Spinner label="Starting the camera" />
            </div>
          )}
          {(status === "unsupported" || status === "denied" || status === "error") && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center text-sm text-fg-muted">
              <CameraIcon className="h-8 w-8" />
              <p role="status">{error}</p>
            </div>
          )}
          {status === "scanning" && <div className="pointer-events-none absolute inset-10 rounded-lg border-2 border-primary/80" aria-hidden />}
        </div>

        {problem && (
          <div role="alert" className="flex items-start justify-between gap-3 rounded-lg bg-danger-soft p-3 text-sm text-danger">
            <span>{problem}</span>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setProblem(null)}
            >
              Scan again
            </Button>
          </div>
        )}

        <form onSubmit={submitPasted} className="flex items-end gap-2">
          <div className="flex-1">
            <Input label="Or paste the code" value={pasted} onChange={(e) => setPasted(e.target.value)} spellCheck={false} autoComplete="off" />
          </div>
          <Button type="submit" variant="secondary" disabled={!pasted.trim()}>
            Use
          </Button>
        </form>
      </div>
    </Modal>
  );
}

export interface QrScanButtonProps {
  onResult: (result: Valid) => void;
  className?: string;
  scannerOptions?: QrScannerModalProps["scannerOptions"];
}

/** "Scan QR" button that opens the scanner; mount it next to an address field. */
export function QrScanButton({ onResult, className, scannerOptions }: QrScanButtonProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="ghost" size="sm" className={className} leftIcon={<CameraIcon className="h-4 w-4" />} onClick={() => setOpen(true)}>
        Scan QR
      </Button>
      {open && <QrScannerModal open onClose={() => setOpen(false)} onResult={onResult} scannerOptions={scannerOptions} />}
    </>
  );
}
