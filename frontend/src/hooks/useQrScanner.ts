"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/** The slice of the Barcode Detection API the scanner uses. */
export interface QrDetector {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue: string }>>;
}

export type QrScannerStatus = "idle" | "starting" | "scanning" | "unsupported" | "denied" | "error";

export interface QrScannerOptions {
  /** Called once with the first decoded value; scanning stops afterwards. */
  onDetect: (value: string) => void;
  /** Start the camera when true (e.g. while the scanner dialog is open). */
  active: boolean;
  /** Test seam: build a detector (default: window.BarcodeDetector for QR codes). */
  createDetector?: () => QrDetector | null;
  /** Test seam: media devices (default: navigator.mediaDevices). */
  mediaDevices?: Pick<MediaDevices, "getUserMedia"> | null;
  /** Milliseconds between detection attempts. */
  intervalMs?: number;
}

function defaultDetector(): QrDetector | null {
  const ctor = (globalThis as { BarcodeDetector?: new (opts: { formats: string[] }) => QrDetector }).BarcodeDetector;
  return ctor ? new ctor({ formats: ["qr_code"] }) : null;
}

function defaultMediaDevices(): Pick<MediaDevices, "getUserMedia"> | null {
  return typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function" ? navigator.mediaDevices : null;
}

/**
 * Read QR codes from the rear camera with the browser's BarcodeDetector.
 * Returns a ref for the <video> element and the scanner status; browsers
 * without the API (or without a camera) report "unsupported" so the UI can
 * offer to paste the code instead. The camera is released when `active`
 * turns false or the component unmounts.
 */
export function useQrScanner({
  onDetect,
  active,
  createDetector = defaultDetector,
  mediaDevices = defaultMediaDevices(),
  intervalMs = 250,
}: QrScannerOptions): { videoRef: RefObject<HTMLVideoElement | null>; status: QrScannerStatus; error: string | null } {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [status, setStatus] = useState<QrScannerStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const onDetectRef = useRef(onDetect);
  useEffect(() => {
    onDetectRef.current = onDetect;
  }, [onDetect]);

  const fail = useCallback((next: QrScannerStatus, message: string | null) => {
    setStatus(next);
    setError(message);
  }, []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const video = videoRef.current;

    const detector = createDetector();
    if (!detector || !mediaDevices) {
      queueMicrotask(() => !cancelled && fail("unsupported", "This browser can't scan QR codes with the camera."));
      return () => {
        cancelled = true;
      };
    }

    queueMicrotask(() => !cancelled && fail("starting", null));
    mediaDevices
      .getUserMedia({ video: { facingMode: "environment" }, audio: false })
      .then(async (media) => {
        if (cancelled) {
          media.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = media;
        if (video) {
          video.srcObject = media;
          // Autoplay may be refused (or unimplemented); detection still works on a paused frame.
          await Promise.resolve()
            .then(() => video.play())
            .catch(() => undefined);
        }
        setStatus("scanning");
        const tick = async () => {
          if (cancelled) return;
          try {
            const codes = video ? await detector.detect(video) : [];
            const value = codes.find((code) => code.rawValue)?.rawValue;
            if (value && !cancelled) {
              cancelled = true;
              stream?.getTracks().forEach((track) => track.stop());
              onDetectRef.current(value);
              return;
            }
          } catch {
            // A frame that isn't ready yet; try the next one.
          }
          timer = setTimeout(tick, intervalMs);
        };
        void tick();
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const name = err instanceof Error ? err.name : "";
        if (name === "NotAllowedError" || name === "SecurityError") fail("denied", "Camera access was blocked. Allow it in your browser settings, or paste the code below.");
        else if (name === "NotFoundError" || name === "OverconstrainedError") fail("unsupported", "No camera was found on this device.");
        else fail("error", "The camera couldn't be started.");
      });

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      if (video) video.srcObject = null;
    };
  }, [active, createDetector, mediaDevices, intervalMs, fail]);

  return { videoRef, status: active ? status : "idle", error: active ? error : null };
}
