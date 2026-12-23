/**
 * CSV statement export helpers (GET /account/:id/transactions/export.csv).
 * The backend takes ISO-8601 `from`/`to`, defaults to the last 365 days and
 * rejects ranges over one year (EXPORT_RANGE_TOO_LARGE).
 *
 * Exports are always produced by the backend and streamed to the browser so
 * the full history is covered (client-side exports were limited to loaded pages).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Matches backend MAX_EXPORT_RANGE_MS (366 days, leap years included). */
export const MAX_EXPORT_RANGE_DAYS = 366;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD for a Date, in local time. */
export function toDayString(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function defaultExportRange(now: Date = new Date()): { from: string; to: string } {
  return { from: toDayString(new Date(now.getTime() - 365 * DAY_MS)), to: toDayString(now) };
}

/** Validation message for a day range, or null when it is fine to send. */
export function validateExportRange(from: string, to: string): string | null {
  if (!DAY.test(from) || !DAY.test(to)) return "Choose a start and end date.";
  const start = new Date(`${from}T00:00:00`).getTime();
  const end = new Date(`${to}T23:59:59.999`).getTime();
  if (start > end) return "The start date must be before the end date.";
  if (end - start > MAX_EXPORT_RANGE_DAYS * DAY_MS) return "Exports can cover at most one year.";
  return null;
}

/** Local-day range as the ISO timestamps the backend expects (end of day inclusive). */
export function exportRangeQuery(from: string, to: string, now: Date = new Date()): { from: string; to: string } {
  const end = new Date(`${to}T23:59:59.999`);
  return {
    from: new Date(`${from}T00:00:00`).toISOString(),
    // The backend measures the range against `to`; don't ask for the future.
    to: (end.getTime() > now.getTime() ? now : end).toISOString(),
  };
}

export function exportFileName(account: string, from: string, to: string): string {
  return `globewallet-${account.slice(0, 6)}-${from}_${to}.csv`;
}

/** Error thrown when the backend rejects an export request. */
export class ExportError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = "ExportError";
    this.code = code;
    this.status = status;
  }
}

/** Human-readable messages for stable backend error codes. */
const ERROR_MESSAGES: Record<string, string> = {
  EXPORT_RANGE_TOO_LARGE: "Exports can cover at most one year.",
  INVALID_EXPORT_RANGE: "Choose a valid start and end date.",
  ACCOUNT_NOT_FOUND: "Account not found.",
  RATE_LIMITED: "Too many export requests. Try again shortly.",
};

export interface ExportCsvOptions {
  /** Base URL of the backend API (e.g. `http://localhost:4000`). Defaults to same-origin. */
  baseUrl?: string;
  /** Optional bearer token for authenticated requests. */
  token?: string;
  /** Abort signal to cancel the download. */
  signal?: AbortSignal;
  /** Override `fetch` (used by tests). */
  fetchImpl?: typeof fetch;
  /** Override the browser download trigger (used by tests). */
  onDownload?: (blob: Blob, fileName: string) => void;
}

/** Build the backend export URL for an account and ISO range. */
export function buildExportUrl(
  account: string,
  from: string,
  to: string,
  baseUrl = "",
): string {
  const params = new URLSearchParams({ from, to });
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}/account/${encodeURIComponent(account)}/transactions/export.csv?${params.toString()}`;
}

/** Parse a backend error envelope into an ExportError. */
async function toExportError(response: Response): Promise<ExportError> {
  let code = `HTTP_${response.status}`;
  let message = response.statusText || "Export failed.";
  try {
    const body = (await response.json()) as {
      error?: { code?: string; message?: string } | string;
      code?: string;
      message?: string;
    };
    const err = typeof body.error === "object" && body.error !== null ? body.error : undefined;
    const parsedCode = err?.code ?? body.code ?? (typeof body.error === "string" ? body.error : undefined);
    const parsedMessage = err?.message ?? body.message;
    if (parsedCode) code = parsedCode;
    if (parsedMessage) message = parsedMessage;
  } catch {
    // Non-JSON error body; keep the status-based defaults.
  }
  return new ExportError(ERROR_MESSAGES[code] ?? message, code, response.status);
}

/** Trigger a browser download for a Blob and revoke the object URL afterwards. */
export function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * Stream the backend CSV export for `account` over the given local-day range
 * and trigger a browser download. Resolves with the downloaded Blob.
 */
export async function downloadExportCsv(
  account: string,
  from: string,
  to: string,
  options: ExportCsvOptions = {},
): Promise<Blob> {
  const validation = validateExportRange(from, to);
  if (validation) throw new ExportError(validation, "INVALID_EXPORT_RANGE", 400);

  const query = exportRangeQuery(from, to);
  const url = buildExportUrl(account, query.from, query.to, options.baseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;

  const headers: Record<string, string> = { Accept: "text/csv" };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  const response = await fetchImpl(url, {
    method: "GET",
    headers,
    signal: options.signal,
  });

  if (!response.ok) throw await toExportError(response);

  const fileName = exportFileName(account, from, to);
  const blob = await streamResponseToBlob(response, "text/csv;charset=utf-8");

  if (options.onDownload) {
    options.onDownload(blob, fileName);
  } else {
    triggerBlobDownload(blob, fileName);
  }

  return blob;
}

/** Read a response body as a stream into a Blob, falling back to `blob()` when unavailable. */
async function streamResponseToBlob(response: Response, type: string): Promise<Blob> {
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const blob = await response.blob();
    return blob.type ? blob : new Blob([blob], { type });
  }

  const reader = body.getReader();
  const chunks: BlobPart[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return new Blob(chunks, { type });
}
/** Save text as a file through a temporary object URL. */
export function downloadTextFile(fileName: string, text: string, type = "text/csv;charset=utf-8"): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
