import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";

export type SpanKind = "SERVER" | "CLIENT" | "INTERNAL" | "PRODUCER" | "CONSUMER";

export interface SpanContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
}

export interface SpanStatus {
  code: "UNSET" | "OK" | "ERROR";
  message?: string;
}

export interface SpanEvent {
  name: string;
  timeMs: number;
  attributes?: Record<string, unknown>;
}

export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentId?: string;
  name: string;
  kind: SpanKind;
  startTimeMs: number;
  endTimeMs?: number;
  durationMs?: number;
  status: SpanStatus;
  attributes: Record<string, string | number | boolean>;
  events: SpanEvent[];
}

/**
 * Allowlist of span attribute keys that are safe to record.
 * Any attribute not present here is dropped before it reaches a span,
 * preventing addresses, secrets, and other PII from leaking into traces.
 */
export const ALLOWED_SPAN_ATTRIBUTES: ReadonlySet<string> = new Set([
  "http.method",
  "http.route",
  "http.target",
  "http.status_code",
  "http.scheme",
  "http.host",
  "http.user_agent",
  "http.request_content_length",
  "http.response_content_length",
  "rpc.system",
  "rpc.service",
  "rpc.method",
  "db.system",
  "db.operation",
  "db.name",
  "error",
  "error.type",
  "error.code",
  "error.message",
  "exception.type",
  "exception.message",
  "exception.stacktrace",
  "span.kind",
  "component",
  "operation",
  "service.name",
  "service.version",
  "deployment.environment",
  "request.id",
  "request.method",
  "request.path",
  "response.status_code",
  "duration_ms",
  "retry.count",
  "cache.hit",
  "wallet.network",
  "wallet.operation",
]);

/**
 * Scrub a single attribute value. Strings that look like Stellar addresses,
 * bearer tokens, or other secrets are redacted even when the key is allowed.
 */
function scrubValue(value: unknown): string | number | boolean | undefined {
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  // Stellar public keys (G...) and secret seeds (S...) are 56-char base32 strings.
  if (/\b[GS][A-Z2-7]{55}\b/.test(value)) {
    return "[REDACTED]";
  }
  // Bearer tokens / JWTs / API keys.
  if (/\bBearer\s+\S+/i.test(value) || /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/.test(value)) {
    return "[REDACTED]";
  }
  return value;
}

/**
 * Filter and scrub a set of attributes against the allowlist.
 */
export function scrubAttributes(
  attrs: Record<string, unknown>
): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {};
  for (const [key, raw] of Object.entries(attrs)) {
    if (!ALLOWED_SPAN_ATTRIBUTES.has(key)) continue;
    const value = scrubValue(raw);
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Determine whether a trace should be sampled based on the
 * TELEMETRY_SAMPLE_RATE env var (0..1). Defaults to 1 (sample everything).
 */
export function shouldSample(): boolean {
  const raw = process.env.TELEMETRY_SAMPLE_RATE;
  if (raw === undefined || raw === "") return true;
  const rate = Number(raw);
  if (!Number.isFinite(rate) || rate < 0) return true;
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  return Math.random() < rate;
}

export class Span {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentId?: string;
  readonly kind: SpanKind;
  readonly startTimeMs: number;
  name: string;
  endTimeMs?: number;
  durationMs?: number;
  status: SpanStatus = { code: "UNSET" };
  attributes: Record<string, string | number | boolean> = {};
  events: SpanEvent[] = [];
  private sampled: boolean;

  constructor(
    name: string,
    options: {
      traceId?: string;
      spanId?: string;
      parentId?: string;
      kind?: SpanKind;
      attributes?: Record<string, string | number | boolean>;
      sampled?: boolean;
    } = {}
  ) {
    this.name = name;
    this.traceId = options.traceId ?? crypto.randomBytes(16).toString("hex");
    this.spanId = options.spanId ?? crypto.randomBytes(8).toString("hex");
    this.parentId = options.parentId;
    this.kind = options.kind ?? "INTERNAL";
    this.startTimeMs = Date.now();
    this.sampled = options.sampled ?? shouldSample();
    if (options.attributes) {
      Object.assign(this.attributes, scrubAttributes(options.attributes));
    }
  }

  setAttribute(key: string, value: string | number | boolean): this {
    const scrubbed = scrubAttributes({ [key]: value });
    Object.assign(this.attributes, scrubbed);
    return this;
  }

  setAttributes(attrs: Record<string, string | number | boolean>): this {
    Object.assign(this.attributes, scrubAttributes(attrs));
    return this;
  }

  setStatus(status: SpanStatus): this {
    this.status = status;
    return this;
  }

  recordException(err: unknown): this {
    this.status = {
      code: "ERROR",
      message: err instanceof Error ? err.message : String(err),
    };
    this.addEvent("exception", {
      "exception.type": err instanceof Error ? err.name : typeof err,
      "exception.message": err instanceof Error ? err.message : String(err),
      "exception.stacktrace": err instanceof Error ? err.stack : undefined,
    });
    return this;
  }

  addEvent(name: string, attributes?: Record<string, unknown>): this {
    this.events.push({
      name,
      timeMs: Date.now(),
      attributes: attributes ? scrubAttributes(attributes) : undefined,
    });
    return this;
  }

  end(status?: SpanStatus): void {
    if (this.endTimeMs !== undefined) return;
    this.endTimeMs = Date.now();
    this.durationMs = this.endTimeMs - this.startTimeMs;
    if (status) {
      this.status = status;
    } else if (this.status.code === "UNSET") {
      this.status = { code: "OK" };
    }
    if (this.sampled) {
      telemetryRegistry.record(this.toRecord());
    }
  }

  toRecord(): SpanRecord {
    return {
      traceId: this.traceId,
      spanId: this.spanId,
      parentId: this.parentId,
      name: this.name,
      kind: this.kind,
      startTimeMs: this.startTimeMs,
      endTimeMs: this.endTimeMs,
      durationMs: this.durationMs,
      status: this.status,
      attributes: { ...this.attributes },
      events: [...this.events],
    };
  }

  /** W3C Traceparent string: 00-{traceId}-{spanId}-01 */
  toTraceparent(): string {
    return `00-${this.traceId}-${this.spanId}-01`;
  }
}

class TelemetryRegistry {
  private spans: SpanRecord[] = [];
  private maxSpans = 1000;

  record(span: SpanRecord): void {
    this.spans.push(span);
    if (this.spans.length > this.maxSpans) {
      this.spans.shift();
    }
  }

  getRecentSpans(): SpanRecord[] {
    return [...this.spans];
  }

  clear(): void {
    this.spans = [];
  }
}

export const telemetryRegistry = new TelemetryRegistry();

const asyncLocalStorage = new AsyncLocalStorage<Span>();

/** Parse W3C traceparent header: 00-{traceId}-{spanId}-{flags} */
export function parseTraceparent(header?: string | string[]): { traceId: string; parentId: string } | null {
  if (typeof header !== "string") return null;
  const match = header.trim().match(/^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i);
  if (!match) return null;
  return { traceId: match[1].toLowerCase(), parentId: match[2].toLowerCase() };
}

/** Get the currently active span in the async context. */
export function getActiveSpan(): Span | undefined {
  return asyncLocalStorage.getStore();
}

/** Get the active trace ID (or empty string if none active). */
export function getActiveTraceId(): string | undefined {
  return asyncLocalStorage.getStore()?.traceId;
}

/**
 * Execute an async function within a custom span.
 * Automatically links parent-child spans and records exceptions.
 */
export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean> = {},
  fn: (span: Span) => Promise<T>,
  kind: SpanKind = "INTERNAL"
): Promise<T> {
  const parent = getActiveSpan();
  const traceId = parent?.traceId ?? crypto.randomBytes(16).toString("hex");
  const parentId = parent?.spanId;

  const span = new Span(name, {
    traceId,
    parentId,
    kind,
    attributes,
  });

  return asyncLocalStorage.run(span, async () => {
    try {
      const result = await fn(span);
      span.end({ code: "OK" });
      return result;
    } catch (err) {
      span.recordException(err);
      span.end({ code: "ERROR", message: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  });
}

/**
 * Run a synchronous function within a span.
 */
export function withSpanSync<T>(
  name: string,
  attributes: Record<string, string | number | boolean> = {},
  fn: (span: Span) => T,
  kind: SpanKind = "INTERNAL"
): T {
  const parent = getActiveSpan();
  const traceId = parent?.traceId ?? crypto.randomBytes(16).toString("hex");
  const parentId = parent?.spanId;

  const span = new Span(name, {
    traceId,
    parentId,
    kind,
    attributes,
  });

  return asyncLocalStorage.run(span, () => {
    try {
      const result = fn(span);
      span.end({ code: "OK" });
      return result;
    } catch (err) {
      span.recordException(err);
      span.end({ code: "ERROR", message: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  });
}
