import * as StellarSdk from "@stellar/stellar-sdk";
import { z } from "zod";
import { config } from "../../config";
import { AppError, type ErrorCode, type ValidationIssue } from "../../errors/appError";
import type { AuditEventType } from "../auditLog";
import {
  SafeFetchError,
  isValidPublicHostname,
  safeHttpsRequest,
  type SafeHttpsMethod,
  type SafeHttpsResponse,
} from "../safeHttpsFetch";
import { EphemeralCustomerStore } from "./ephemeralCustomerStore";

/**
 * SEP-12 (KYC API) client and ephemeral passthrough service (#479).
 *
 * The wallet backend never persists customer PII. Callers validate and stage a
 * submission in an encrypted, TTL-bounded in-memory store, forward it to the
 * allowlisted anchor's KYC server over the SSRF-guarded transport, and the
 * staged copy is wiped in a `finally` block whether the anchor call succeeds
 * or fails. Audit metadata records only field names, field count, status and
 * stable error codes — never values, customer ids or anchor tokens.
 *
 * Reference: https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0012.md
 */

export const SEP12_DEFAULT_TIMEOUT_MS = 5_000;
export const SEP12_DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;
export const SEP12_DEFAULT_MAX_REQUEST_BYTES = 64 * 1024;

const MAX_CUSTOMER_FIELDS = 64;
const MAX_FIELD_NAME_LENGTH = 64;
const MAX_FIELD_VALUE_LENGTH = 2048;
const MAX_CUSTOMER_ID_LENGTH = 256;
const MAX_TOKEN_LENGTH = 16_384;
const FIELD_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const CUSTOMER_TYPE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const LANGUAGE_PATTERN = /^[a-z]{2}(?:-[A-Z]{2})?$/;
const CUSTOMER_ID_PATTERN = /^[^\s/?#]{1,256}$/;

const SEP12_ERROR_STATUS: Partial<Record<ErrorCode, number>> = {
  ANCHOR_AUTH_REQUIRED: 401,
  ANCHOR_UNAVAILABLE: 503,
  ANCHOR_ENDPOINT_INVALID: 502,
  SEP12_REQUEST_INVALID: 400,
  SEP12_CUSTOMER_NOT_FOUND: 404,
  SEP12_CUSTOMER_REJECTED: 422,
  SEP12_INVALID_RESPONSE: 502,
};

export class Sep12Error extends AppError {
  constructor(
    code: ErrorCode,
    message: string,
    options: { retryable?: boolean; details?: unknown } = {}
  ) {
    const status = SEP12_ERROR_STATUS[code] ?? 502;
    super(message, {
      code,
      status,
      retryable: options.retryable ?? code === "ANCHOR_UNAVAILABLE",
      details: options.details,
    });
    this.name = "Sep12Error";
  }
}

export type Sep12CustomerStatus = "ACCEPTED" | "PROCESSING" | "NEEDS_INFO" | "REJECTED";

export interface Sep12CustomerField {
  type?: string;
  description?: string;
  choices?: string[];
  optional?: boolean;
  status?: string;
  error?: string;
}

export interface Sep12CustomerResponse {
  id?: string;
  status: Sep12CustomerStatus;
  fields?: Record<string, Sep12CustomerField>;
  provided_fields?: Record<string, Sep12CustomerField>;
  message?: string;
}

export type Sep12CustomerFieldValue = string | number | boolean | null;
export type Sep12CustomerSubmission = Record<string, Sep12CustomerFieldValue>;

export interface Sep12CustomerQuery {
  id?: string;
  type?: string;
  lang?: string;
}

export interface Sep12HttpRequest {
  url: string;
  method: SafeHttpsMethod;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
}

export type Sep12Transport = (request: Sep12HttpRequest) => Promise<SafeHttpsResponse>;
export type Sep12AuditLogger = (
  eventType: AuditEventType,
  actor: string,
  subject: string,
  metadata?: Record<string, unknown>
) => Promise<void>;

export interface Sep12ClientOptions {
  /** Base URL of the anchor's `KYC_SERVER`, e.g. `https://anchor.example/kyc`. */
  baseUrl: string;
  /** SEP-10 anchor JWT. Stored in memory only and never logged or returned. */
  token: string;
  /** Stellar account the JWT belongs to (checksummed G-address). */
  account: string;
  transport?: Sep12Transport;
  timeoutMs?: number;
  maxBytes?: number;
  maxRequestBytes?: number;
}

export interface Sep12KycServiceOptions {
  client: Sep12Client;
  /** Audit actor, usually the JWT subject from the request. */
  actor: string;
  store?: EphemeralCustomerStore;
  audit?: Sep12AuditLogger;
}

const fieldValueSchema = z.union([
  z.string().max(MAX_FIELD_VALUE_LENGTH),
  z.number().refine((value) => Number.isFinite(value), "Must be a finite number"),
  z.boolean(),
  z.null(),
]);

const customerSubmissionSchema = z
  .record(z.string().regex(FIELD_NAME_PATTERN, "Invalid customer field name"), fieldValueSchema)
  .refine(
    (value) => Object.keys(value).length <= MAX_CUSTOMER_FIELDS,
    `A customer submission may contain at most ${MAX_CUSTOMER_FIELDS} fields`
  );

const customerQuerySchema = z
  .object({
    id: z.string().min(1).max(MAX_CUSTOMER_ID_LENGTH).optional(),
    type: z.string().regex(CUSTOMER_TYPE_PATTERN, "Invalid customer type").optional(),
    lang: z.string().regex(LANGUAGE_PATTERN, "Invalid language tag").optional(),
  })
  .strict()
  .refine((query) => query.id !== undefined || query.type !== undefined, {
    message: "Either id or type is required to look up a SEP-12 customer",
    path: ["type"],
  });

const anchorCustomerFieldSchema = z.object({
  type: z.string().max(64).optional(),
  description: z.string().max(2000).optional(),
  choices: z.array(z.string().max(256)).max(200).optional(),
  optional: z.boolean().optional(),
  status: z.string().max(32).optional(),
  error: z.string().max(1000).optional(),
});

const customerResponseSchema = z.object({
  id: z.string().min(1).max(MAX_CUSTOMER_ID_LENGTH).optional(),
  status: z.enum(["ACCEPTED", "PROCESSING", "NEEDS_INFO", "REJECTED"]),
  fields: z.record(z.string().max(MAX_FIELD_NAME_LENGTH), anchorCustomerFieldSchema).optional(),
  provided_fields: z
    .record(z.string().max(MAX_FIELD_NAME_LENGTH), anchorCustomerFieldSchema)
    .optional(),
  message: z.string().max(2000).optional(),
});

function issuesFromZod(
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>
): ValidationIssue[] {
  // Keep paths/messages only. Never copy `issue.input`, which is PII.
  return issues.map((issue) => ({
    location: "body",
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}

function invalidRequest(issues: ValidationIssue[]): Sep12Error {
  return new Sep12Error("SEP12_REQUEST_INVALID", "Invalid SEP-12 customer request", {
    details: issues,
  });
}

/** Validate a flat SEP-12 customer payload without echoing field values. */
export function validateSep12CustomerSubmission(input: unknown): Sep12CustomerSubmission {
  const parsed = customerSubmissionSchema.safeParse(input);
  if (!parsed.success) {
    throw invalidRequest(issuesFromZod(parsed.error.issues));
  }

  const data = parsed.data;
  const issues: ValidationIssue[] = [];

  if (
    data.id !== undefined &&
    (typeof data.id !== "string" ||
      data.id.length === 0 ||
      data.id.length > MAX_CUSTOMER_ID_LENGTH ||
      !CUSTOMER_ID_PATTERN.test(data.id))
  ) {
    issues.push({ location: "body", path: "id", message: "Invalid customer id" });
  }

  if (
    data.type !== undefined &&
    (typeof data.type !== "string" || !CUSTOMER_TYPE_PATTERN.test(data.type))
  ) {
    issues.push({ location: "body", path: "type", message: "Invalid customer type" });
  }

  if (data.id === undefined && data.type === undefined) {
    issues.push({
      location: "body",
      path: "type",
      message: "Either id or type is required for a SEP-12 customer submission",
    });
  }

  if (issues.length > 0) {
    throw invalidRequest(issues);
  }

  return data;
}

function summarizeFields(input: Record<string, unknown>): {
  fieldNames: string[];
  fieldCount: number;
} {
  const fieldNames = Object.keys(input).sort();
  return { fieldNames, fieldCount: fieldNames.length };
}

function errorCodeOf(error: unknown): ErrorCode {
  return error instanceof AppError ? error.code : "INTERNAL_ERROR";
}

function mapTransportError(error: unknown): Sep12Error {
  if (error instanceof Sep12Error) return error;
  if (error instanceof SafeFetchError) {
    if (
      error.reason === "INVALID_URL" ||
      error.reason === "BLOCKED_ADDRESS" ||
      error.reason === "REDIRECT_BLOCKED"
    ) {
      return new Sep12Error("ANCHOR_ENDPOINT_INVALID", "Anchor KYC endpoint is not allowed");
    }
    if (error.reason === "TOO_LARGE") {
      return new Sep12Error("SEP12_INVALID_RESPONSE", "Anchor KYC response exceeds size limit");
    }
    return new Sep12Error("ANCHOR_UNAVAILABLE", "Anchor KYC service is unavailable", {
      retryable: true,
    });
  }
  return new Sep12Error("ANCHOR_UNAVAILABLE", "Anchor KYC service is unavailable", {
    retryable: true,
  });
}

function mapHttpFailure(status: number): Sep12Error {
  if (status === 401 || status === 403) {
    return new Sep12Error(
      "ANCHOR_AUTH_REQUIRED",
      "Anchor authentication is required or has expired"
    );
  }
  if (status === 404) {
    return new Sep12Error("SEP12_CUSTOMER_NOT_FOUND", "Anchor has no customer record");
  }
  if (status === 400 || status === 409 || status === 413 || status === 422) {
    return new Sep12Error("SEP12_CUSTOMER_REJECTED", "Anchor rejected the customer information");
  }
  if (status === 429 || status >= 500) {
    return new Sep12Error("ANCHOR_UNAVAILABLE", "Anchor KYC service is unavailable", {
      retryable: true,
    });
  }
  return new Sep12Error("SEP12_INVALID_RESPONSE", "Anchor returned an unexpected response", {
    details: { status },
  });
}

function parseCustomerResponse(body: string): Sep12CustomerResponse {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new Sep12Error("SEP12_INVALID_RESPONSE", "Anchor returned a malformed response");
  }
  const parsed = customerResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new Sep12Error("SEP12_INVALID_RESPONSE", "Anchor returned a malformed response");
  }
  return parsed.data;
}

export class Sep12Client {
  readonly account: string;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly transport: Sep12Transport;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxRequestBytes: number;

  constructor(options: Sep12ClientOptions) {
    let url: URL;
    try {
      url = new URL(options.baseUrl);
    } catch {
      throw new Sep12Error("ANCHOR_ENDPOINT_INVALID", "Anchor KYC endpoint URL is invalid");
    }
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.port !== "" && url.port !== "443") ||
      !isValidPublicHostname(url.hostname)
    ) {
      throw new Sep12Error("ANCHOR_ENDPOINT_INVALID", "Anchor KYC endpoint URL is invalid");
    }
    if (
      typeof options.token !== "string" ||
      options.token.length === 0 ||
      options.token.length > MAX_TOKEN_LENGTH ||
      /\s/.test(options.token)
    ) {
      throw new Sep12Error("ANCHOR_AUTH_REQUIRED", "Anchor session token is invalid");
    }
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(options.account)) {
      throw new Sep12Error("SEP12_REQUEST_INVALID", "Anchor account is invalid");
    }

    const timeoutMs = options.timeoutMs ?? SEP12_DEFAULT_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? SEP12_DEFAULT_MAX_RESPONSE_BYTES;
    const maxRequestBytes = options.maxRequestBytes ?? SEP12_DEFAULT_MAX_REQUEST_BYTES;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Sep12Error("ANCHOR_ENDPOINT_INVALID", "Anchor KYC timeout is invalid");
    }
    if (!Number.isFinite(maxBytes) || maxBytes <= 0 || !Number.isFinite(maxRequestBytes) || maxRequestBytes <= 0) {
      throw new Sep12Error("ANCHOR_ENDPOINT_INVALID", "Anchor KYC size limit is invalid");
    }

    this.baseUrl = url.toString().replace(/\/+$/, "");
    this.token = options.token;
    this.account = options.account;
    this.transport =
      options.transport ??
      ((request) =>
        safeHttpsRequest(request.url, {
          method: request.method,
          headers: request.headers,
          body: request.body,
          timeoutMs: request.timeoutMs,
          maxBytes: request.maxBytes,
        }));
    this.timeoutMs = timeoutMs;
    this.maxBytes = maxBytes;
    this.maxRequestBytes = maxRequestBytes;
  }

  async getCustomer(query: Sep12CustomerQuery = {}): Promise<Sep12CustomerResponse> {
    const parsed = customerQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw invalidRequest(issuesFromZod(parsed.error.issues));
    }

    const params = new URLSearchParams();
    if (parsed.data.type) params.set("type", parsed.data.type);
    if (parsed.data.id) params.set("id", parsed.data.id);
    if (parsed.data.lang) params.set("lang", parsed.data.lang);

    const response = await this.send("GET", `/customer?${params.toString()}`);
    if (response.status !== 200) {
      throw mapHttpFailure(response.status);
    }
    return parseCustomerResponse(response.body);
  }

  async putCustomer(input: unknown): Promise<Sep12CustomerResponse> {
    const customer = validateSep12CustomerSubmission(input);
    const body = JSON.stringify(customer);
    if (Buffer.byteLength(body) > this.maxRequestBytes) {
      throw new Sep12Error("SEP12_REQUEST_INVALID", "Customer information exceeds the size limit");
    }

    const response = await this.send("PUT", "/customer", body);
    if (response.status !== 200 && response.status !== 201) {
      throw mapHttpFailure(response.status);
    }
    return parseCustomerResponse(response.body);
  }

  async deleteCustomer(customerId: string): Promise<void> {
    if (
      typeof customerId !== "string" ||
      customerId.length === 0 ||
      customerId.length > MAX_CUSTOMER_ID_LENGTH ||
      !CUSTOMER_ID_PATTERN.test(customerId)
    ) {
      throw new Sep12Error("SEP12_REQUEST_INVALID", "Invalid SEP-12 customer id");
    }

    const response = await this.send("DELETE", `/customer/${encodeURIComponent(customerId)}`);
    if (response.status === 200 || response.status === 204 || response.status === 404) {
      return;
    }
    throw mapHttpFailure(response.status);
  }

  private async send(
    method: SafeHttpsMethod,
    path: string,
    body?: string
  ): Promise<SafeHttpsResponse> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    try {
      return await this.transport({
        url: `${this.baseUrl}${path}`,
        method,
        headers,
        body,
        timeoutMs: this.timeoutMs,
        maxBytes: this.maxBytes,
      });
    } catch (error) {
      throw mapTransportError(error);
    }
  }
}

/**
 * High-level SEP-12 passthrough. Stages customer PII encrypted in memory,
 * submits it to the anchor, audits PII-free metadata, and always deletes the
 * staged copy in `finally` — including when validation, the anchor call or
 * response parsing fails.
 */
export class Sep12KycService {
  private readonly client: Sep12Client;
  private readonly actor: string;
  private readonly store: EphemeralCustomerStore;
  private readonly audit?: Sep12AuditLogger;

  constructor(options: Sep12KycServiceOptions) {
    if (
      typeof options.actor !== "string" ||
      options.actor.trim().length === 0 ||
      options.actor.length > 128
    ) {
      throw new Sep12Error("SEP12_REQUEST_INVALID", "SEP-12 audit actor is invalid");
    }
    this.client = options.client;
    this.actor = options.actor;
    this.store =
      options.store ??
      new EphemeralCustomerStore({
        ttlMs: config.SEP12_EPHEMERAL_TTL_MS,
        maxBytes: config.SEP12_MAX_PAYLOAD_BYTES,
      });
    this.audit = options.audit;
  }

  getCustomer(query: Sep12CustomerQuery = {}): Promise<Sep12CustomerResponse> {
    return this.client.getCustomer(query);
  }

  async submitCustomer(input: unknown): Promise<Sep12CustomerResponse> {
    let customer: Sep12CustomerSubmission;
    try {
      customer = validateSep12CustomerSubmission(input);
    } catch (error) {
      await this.safeAudit("SEP12_CUSTOMER_SUBMISSION_FAILED", {
        fieldNames: [],
        fieldCount: 0,
        errorCode: errorCodeOf(error),
      });
      throw error;
    }

    const fieldSummary = summarizeFields(customer);
    let token: string;
    try {
      token = this.store.stage(customer);
    } catch (error) {
      await this.safeAudit("SEP12_CUSTOMER_SUBMISSION_FAILED", {
        ...fieldSummary,
        errorCode: "SEP12_REQUEST_INVALID",
      });
      if (error instanceof RangeError) {
        throw new Sep12Error("SEP12_REQUEST_INVALID", "Customer information exceeds the size limit");
      }
      throw error;
    }

    let response: Sep12CustomerResponse;
    try {
      const staged = this.store.retrieve(token);
      if (!staged) {
        throw new Sep12Error(
          "SEP12_REQUEST_INVALID",
          "Customer submission expired before it could be sent"
        );
      }
      response = await this.client.putCustomer(staged);
    } catch (error) {
      await this.safeAudit("SEP12_CUSTOMER_SUBMISSION_FAILED", {
        ...fieldSummary,
        errorCode: errorCodeOf(error),
      });
      throw error;
    } finally {
      this.store.delete(token);
    }

    await this.safeAudit(
      response.status === "REJECTED" ? "SEP12_CUSTOMER_REJECTED" : "SEP12_CUSTOMER_SUBMITTED",
      {
        ...fieldSummary,
        anchorStatus: response.status,
      }
    );
    return response;
  }

  async deleteCustomer(customerId: string): Promise<void> {
    try {
      await this.client.deleteCustomer(customerId);
    } catch (error) {
      await this.safeAudit("SEP12_CUSTOMER_DELETE_FAILED", {
        errorCode: errorCodeOf(error),
      });
      throw error;
    }
    await this.safeAudit("SEP12_CUSTOMER_DELETED", {});
  }

  /** Exposed for callers/tests that need to purge staged entries explicitly. */
  purgeExpired(): number {
    return this.store.purgeExpired();
  }

  private async safeAudit(
    eventType: Extract<AuditEventType, `SEP12_${string}`>,
    metadata: Record<string, unknown>
  ): Promise<void> {
    try {
      if (this.audit) {
        await this.audit(eventType, this.actor, this.client.account, metadata);
      } else {
        const { logAuditEvent } = await import("../auditLog");
        await logAuditEvent(eventType, this.actor, this.client.account, metadata);
      }
    } catch {
      // Audit outages must not turn a completed anchor submission into a
      // failure; never log the error object, which could include metadata.
      console.error("Failed to write SEP-12 audit event", eventType);
    }
  }
}
