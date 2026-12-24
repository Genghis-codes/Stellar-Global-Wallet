import * as StellarSdk from "@stellar/stellar-sdk";
import {
  EphemeralCustomerStore,
} from "../../../src/services/anchors/ephemeralCustomerStore";
import {
  Sep12Client,
  Sep12Error,
  Sep12KycService,
  validateSep12CustomerSubmission,
  type Sep12AuditLogger,
  type Sep12HttpRequest,
  type Sep12Transport,
} from "../../../src/services/anchors/sep12";
import { SafeFetchError } from "../../../src/services/safeHttpsFetch";

const ACCOUNT = StellarSdk.Keypair.random().publicKey();
const TOKEN = "header.payload.signature";
const BASE_URL = "https://anchor.example/kyc";
const PII = {
  type: "sep24",
  id: "customer-123",
  first_name: "Alice",
  last_name: "Example",
  email_address: "alice@example.com",
  bank_account_number: "123-45-6789",
};
const PII_VALUES = [
  "Alice",
  "Example",
  "alice@example.com",
  "123-45-6789",
  "customer-123",
  TOKEN,
];

function okCustomer(status = "NEEDS_INFO", extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    id: "customer-123",
    status,
    fields: { email_address: { type: "string", description: "Email", optional: false } },
    provided_fields: { first_name: { type: "string", description: "First name" } },
    ...extra,
  });
}

function mockTransport(
  handler: (request: Sep12HttpRequest) => Promise<{ status: number; body: string }> | { status: number; body: string }
): { transport: Sep12Transport; requests: Sep12HttpRequest[] } {
  const requests: Sep12HttpRequest[] = [];
  const transport: Sep12Transport = async (request) => {
    requests.push(request);
    return handler(request);
  };
  return { transport, requests };
}

function makeClient(transport: Sep12Transport, overrides: Record<string, unknown> = {}) {
  return new Sep12Client({
    baseUrl: BASE_URL,
    token: TOKEN,
    account: ACCOUNT,
    transport,
    ...overrides,
  });
}

async function expectSep12Error(
  promise: Promise<unknown>,
  code: string
): Promise<Sep12Error> {
  try {
    await promise;
    throw new Error("Expected a Sep12Error");
  } catch (error) {
    expect(error).toBeInstanceOf(Sep12Error);
    expect((error as Sep12Error).code).toBe(code);
    return error as Sep12Error;
  }
}

describe("Sep12Client (#479)", () => {
  it("validates endpoint configuration before any request", () => {
    const transport = mockTransport(() => ({ status: 200, body: okCustomer() })).transport;
    const invalidUrls = [
      "http://anchor.example/kyc",
      "https://127.0.0.1/kyc",
      "https://localhost/kyc",
      "https://user:pass@anchor.example/kyc",
      "https://anchor.example:8443/kyc",
      "https://anchor.example/kyc?x=1",
    ];
    for (const baseUrl of invalidUrls) {
      expect(
        () => new Sep12Client({ baseUrl, token: TOKEN, account: ACCOUNT, transport })
      ).toThrow(Sep12Error);
    }

    expect(
      () =>
        new Sep12Client({
          baseUrl: BASE_URL,
          token: "bad token",
          account: ACCOUNT,
          transport,
        })
    ).toThrow(Sep12Error);
    expect(
      () =>
        new Sep12Client({
          baseUrl: BASE_URL,
          token: TOKEN,
          account: "not-a-stellar-address",
          transport,
        })
    ).toThrow(Sep12Error);
  });

  it("GET /customer sends the bearer token and query, then validates the response", async () => {
    const { transport, requests } = mockTransport(() => ({
      status: 200,
      body: okCustomer("ACCEPTED"),
    }));
    const client = makeClient(transport);

    const result = await client.getCustomer({ type: "sep24", lang: "en" });

    expect(result.status).toBe("ACCEPTED");
    expect(result.id).toBe("customer-123");
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("GET");
    expect(requests[0].url).toBe(`${BASE_URL}/customer?type=sep24&lang=en`);
    expect(requests[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(requests[0].headers.Accept).toBe("application/json");
    expect(requests[0].body).toBeUndefined();
  });

  it("validates GET query locally and rejects missing selectors", async () => {
    const { transport, requests } = mockTransport(() => ({ status: 200, body: okCustomer() }));
    const client = makeClient(transport);

    await expectSep12Error(client.getCustomer({}), "SEP12_REQUEST_INVALID");
    await expectSep12Error(
      client.getCustomer({ type: "Not Valid!" }),
      "SEP12_REQUEST_INVALID"
    );
    expect(requests).toHaveLength(0);
  });

  it("PUT /customer sends validated fields as JSON and parses the response", async () => {
    const { transport, requests } = mockTransport(() => ({
      status: 200,
      body: okCustomer("PROCESSING"),
    }));
    const client = makeClient(transport);

    const result = await client.putCustomer(PII);

    expect(result.status).toBe("PROCESSING");
    expect(requests[0].method).toBe("PUT");
    expect(requests[0].url).toBe(`${BASE_URL}/customer`);
    expect(requests[0].headers["Content-Type"]).toBe("application/json");
    expect(requests[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(requests[0].body!)).toEqual(PII);
  });

  it("PUT accepts an id-only update and rejects missing id/type", async () => {
    const { transport, requests } = mockTransport(() => ({
      status: 200,
      body: okCustomer("ACCEPTED"),
    }));
    const client = makeClient(transport);

    await expect(client.putCustomer({ id: "customer-123", email_address: "a@b.co" })).resolves.toMatchObject({
      status: "ACCEPTED",
    });
    await expectSep12Error(
      client.putCustomer({ email_address: "a@b.co" }),
      "SEP12_REQUEST_INVALID"
    );
    expect(requests).toHaveLength(1);
  });

  it("rejects malformed submissions without echoing PII values", async () => {
    const { transport, requests } = mockTransport(() => ({
      status: 200,
      body: okCustomer(),
    }));
    const client = makeClient(transport);
    const secret = "alice-secret@example.com";

    const error = await expectSep12Error(
      client.putCustomer({ type: "sep24", "Bad-Field": secret }),
      "SEP12_REQUEST_INVALID"
    );
    expect(JSON.stringify(error.message)).not.toContain(secret);
    expect(JSON.stringify(error.details)).not.toContain(secret);

    await expectSep12Error(
      client.putCustomer({ type: "sep24", address: { city: secret } }),
      "SEP12_REQUEST_INVALID"
    );
    await expectSep12Error(
      client.putCustomer({ type: "sep24", ...Object.fromEntries(
        Array.from({ length: 65 }, (_, i) => [`field_${i}`, "x"])
      ) }),
      "SEP12_REQUEST_INVALID"
    );
    await expectSep12Error(
      client.putCustomer({ type: "sep24", note: secret.repeat(200) }),
      "SEP12_REQUEST_INVALID"
    );
    expect(requests).toHaveLength(0);
  });

  it("rejects PUT payloads over the request byte cap", async () => {
    const { transport, requests } = mockTransport(() => ({
      status: 200,
      body: okCustomer(),
    }));
    const client = makeClient(transport, { maxRequestBytes: 24 });

    await expectSep12Error(
      client.putCustomer({ type: "sep24", email_address: "alice@example.com" }),
      "SEP12_REQUEST_INVALID"
    );
    expect(requests).toHaveLength(0);
  });

  it("DELETE /customer/:id URL-encodes ids and treats 404 as already deleted", async () => {
    const { transport, requests } = mockTransport((request) => ({
      status: request.url.endsWith("customer-404") ? 404 : 204,
      body: "",
    }));
    const client = makeClient(transport);

    await expect(client.deleteCustomer("customer-123")).resolves.toBeUndefined();
    await expect(client.deleteCustomer("customer-404")).resolves.toBeUndefined();
    expect(requests[0].method).toBe("DELETE");
    expect(requests[0].url).toBe(`${BASE_URL}/customer/customer-123`);
    await expectSep12Error(client.deleteCustomer("bad id"), "SEP12_REQUEST_INVALID");
    expect(requests).toHaveLength(2);
  });

  it.each([
    [401, "ANCHOR_AUTH_REQUIRED", false],
    [403, "ANCHOR_AUTH_REQUIRED", false],
    [404, "SEP12_CUSTOMER_NOT_FOUND", false],
    [400, "SEP12_CUSTOMER_REJECTED", false],
    [422, "SEP12_CUSTOMER_REJECTED", false],
    [429, "ANCHOR_UNAVAILABLE", true],
    [500, "ANCHOR_UNAVAILABLE", true],
    [302, "SEP12_INVALID_RESPONSE", false],
  ])("maps anchor HTTP %s to %s", async (status, code, retryable) => {
    const { transport } = mockTransport(() => ({ status, body: "" }));
    const client = makeClient(transport);

    const error = await expectSep12Error(client.getCustomer({ type: "sep24" }), code);
    expect(error.status).toBe(
      code === "ANCHOR_AUTH_REQUIRED"
        ? 401
        : code === "SEP12_CUSTOMER_NOT_FOUND"
          ? 404
          : code === "SEP12_CUSTOMER_REJECTED"
            ? 422
            : code === "ANCHOR_UNAVAILABLE"
              ? 503
              : 502
    );
    expect(Boolean(error.isRetryable())).toBe(retryable);
  });

  it("rejects malformed or schema-invalid anchor responses without echoing them", async () => {
    for (const body of ["not json", JSON.stringify({ status: "MAYBE" }), JSON.stringify({ id: 5 })]) {
      const { transport } = mockTransport(() => ({ status: 200, body }));
      const client = makeClient(transport);
      const error = await expectSep12Error(
        client.getCustomer({ type: "sep24" }),
        "SEP12_INVALID_RESPONSE"
      );
      expect(error.message).not.toContain("MAYBE");
    }
  });

  it("maps transport failures to stable SEP-12/error codes", async () => {
    const cases: Array<[SafeFetchError, string, boolean]> = [
      [new SafeFetchError("BLOCKED_ADDRESS", "blocked"), "ANCHOR_ENDPOINT_INVALID", false],
      [new SafeFetchError("INVALID_URL", "bad"), "ANCHOR_ENDPOINT_INVALID", false],
      [new SafeFetchError("REDIRECT_BLOCKED", "redirect"), "ANCHOR_ENDPOINT_INVALID", false],
      [new SafeFetchError("TIMEOUT", "timeout"), "ANCHOR_UNAVAILABLE", true],
      [new SafeFetchError("NETWORK_ERROR", "network"), "ANCHOR_UNAVAILABLE", true],
      [new SafeFetchError("TOO_LARGE", "large"), "SEP12_INVALID_RESPONSE", false],
    ];
    for (const [failure, code, retryable] of cases) {
      const client = makeClient(async () => {
        throw failure;
      });
      const error = await expectSep12Error(client.getCustomer({ type: "sep24" }), code);
      expect(Boolean(error.isRetryable())).toBe(retryable);
    }

    const client = makeClient(async () => {
      throw new Error("socket details");
    });
    const error = await expectSep12Error(client.getCustomer({ type: "sep24" }), "ANCHOR_UNAVAILABLE");
    expect(error.message).not.toContain("socket details");
  });
});

describe("validateSep12CustomerSubmission (#479)", () => {
  it("accepts flat scalar fields", () => {
    expect(
      validateSep12CustomerSubmission({
        type: "sep24",
        first_name: "Alice",
        age: 30,
        consent: true,
        middle_name: null,
      })
    ).toEqual({
      type: "sep24",
      first_name: "Alice",
      age: 30,
      consent: true,
      middle_name: null,
    });
  });

  it("rejects non-object input without throwing raw TypeError", () => {
    for (const bad of [null, undefined, [], "string", 42]) {
      expect(() => validateSep12CustomerSubmission(bad)).toThrow(Sep12Error);
    }
  });
});

describe("Sep12KycService (#479)", () => {
  const auditCalls: Array<{
    eventType: string;
    actor: string;
    subject: string;
    metadata: Record<string, unknown>;
  }> = [];
  let audit: Sep12AuditLogger;

  beforeEach(() => {
    auditCalls.length = 0;
    audit = async (eventType, actor, subject, metadata = {}) => {
      auditCalls.push({ eventType, actor, subject, metadata });
    };
  });

  it("stages encrypted during the anchor call, audits PII-free metadata and deletes after success", async () => {
    const store = new EphemeralCustomerStore({ ttlMs: 60_000 });
    let stagedDuringCall = -1;
    const { transport } = mockTransport((request) => {
      stagedDuringCall = store.size();
      expect(JSON.parse(request.body!)).toEqual(PII);
      return { status: 200, body: okCustomer("ACCEPTED") };
    });
    const service = new Sep12KycService({
      client: makeClient(transport),
      actor: "user-actor",
      store,
      audit,
    });

    const response = await service.submitCustomer(PII);

    expect(response.status).toBe("ACCEPTED");
    expect(stagedDuringCall).toBe(1);
    expect(store.size()).toBe(0);
    expect(auditCalls).toHaveLength(1);
    expect(auditCalls[0].eventType).toBe("SEP12_CUSTOMER_SUBMITTED");
    expect(auditCalls[0].actor).toBe("user-actor");
    expect(auditCalls[0].subject).toBe(ACCOUNT);
    expect(auditCalls[0].metadata).toEqual({
      fieldNames: [
        "bank_account_number",
        "email_address",
        "first_name",
        "id",
        "last_name",
        "type",
      ],
      fieldCount: 6,
      anchorStatus: "ACCEPTED",
    });

    const auditJson = JSON.stringify(auditCalls);
    for (const pii of PII_VALUES) {
      expect(auditJson).not.toContain(pii);
    }
  });

  it("audits anchor rejections and deletes staged PII", async () => {
    const store = new EphemeralCustomerStore();
    const { transport } = mockTransport(() => ({
      status: 200,
      body: okCustomer("REJECTED", { message: "Name mismatch" }),
    }));
    const service = new Sep12KycService({
      client: makeClient(transport),
      actor: "user-actor",
      store,
      audit,
    });

    const response = await service.submitCustomer(PII);

    expect(response.status).toBe("REJECTED");
    expect(store.size()).toBe(0);
    expect(auditCalls.map((call) => call.eventType)).toEqual(["SEP12_CUSTOMER_REJECTED"]);
    expect(auditCalls[0].metadata.anchorStatus).toBe("REJECTED");
    const auditJson = JSON.stringify(auditCalls);
    for (const pii of PII_VALUES) {
      expect(auditJson).not.toContain(pii);
    }
  });

  it("deletes staged PII and audits a PII-free failure when the anchor call fails", async () => {
    const store = new EphemeralCustomerStore();
    const { transport } = mockTransport(() => ({ status: 503, body: "" }));
    const service = new Sep12KycService({
      client: makeClient(transport),
      actor: "user-actor",
      store,
      audit,
    });

    const error = await expectSep12Error(service.submitCustomer(PII), "ANCHOR_UNAVAILABLE");

    expect(error.isRetryable()).toBe(true);
    expect(store.size()).toBe(0);
    expect(auditCalls).toHaveLength(1);
    expect(auditCalls[0].eventType).toBe("SEP12_CUSTOMER_SUBMISSION_FAILED");
    expect(auditCalls[0].metadata.errorCode).toBe("ANCHOR_UNAVAILABLE");
    const auditJson = JSON.stringify(auditCalls);
    for (const pii of PII_VALUES) {
      expect(auditJson).not.toContain(pii);
    }
  });

  it("deletes staged PII when the anchor throws unexpectedly", async () => {
    const store = new EphemeralCustomerStore();
    const service = new Sep12KycService({
      client: makeClient(async () => {
        throw new Error("boom");
      }),
      actor: "user-actor",
      store,
      audit,
    });

    await expectSep12Error(service.submitCustomer(PII), "ANCHOR_UNAVAILABLE");
    expect(store.size()).toBe(0);
    expect(auditCalls[0].eventType).toBe("SEP12_CUSTOMER_SUBMISSION_FAILED");
  });

  it("rejects invalid submissions before touching the anchor or staging PII", async () => {
    const store = new EphemeralCustomerStore();
    const { transport, requests } = mockTransport(() => ({
      status: 200,
      body: okCustomer("ACCEPTED"),
    }));
    const service = new Sep12KycService({
      client: makeClient(transport),
      actor: "user-actor",
      store,
      audit,
    });

    const error = await expectSep12Error(
      service.submitCustomer({ type: "sep24", Bad_Field: "secret-value" }),
      "SEP12_REQUEST_INVALID"
    );
    expect(JSON.stringify(error.details)).not.toContain("secret-value");
    expect(requests).toHaveLength(0);
    expect(store.size()).toBe(0);
    expect(auditCalls[0].eventType).toBe("SEP12_CUSTOMER_SUBMISSION_FAILED");
    expect(auditCalls[0].metadata).toMatchObject({ fieldCount: 0, errorCode: "SEP12_REQUEST_INVALID" });
  });

  it("rejects oversized payloads at the store boundary and audits failure", async () => {
    const store = new EphemeralCustomerStore({ maxBytes: 24 });
    const { transport, requests } = mockTransport(() => ({
      status: 200,
      body: okCustomer("ACCEPTED"),
    }));
    const service = new Sep12KycService({
      client: makeClient(transport),
      actor: "user-actor",
      store,
      audit,
    });

    await expectSep12Error(
      service.submitCustomer({ type: "sep24", email_address: "alice@example.com" }),
      "SEP12_REQUEST_INVALID"
    );
    expect(requests).toHaveLength(0);
    expect(store.size()).toBe(0);
    expect(auditCalls[0].metadata).toMatchObject({ errorCode: "SEP12_REQUEST_INVALID" });
  });

  it("returns the anchor response even if writing the audit event fails", async () => {
    const store = new EphemeralCustomerStore();
    const { transport } = mockTransport(() => ({
      status: 200,
      body: okCustomer("ACCEPTED"),
    }));
    const failingAudit: Sep12AuditLogger = async () => {
      throw new Error("database down");
    };
    const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const service = new Sep12KycService({
        client: makeClient(transport),
        actor: "user-actor",
        store,
        audit: failingAudit,
      });

      await expect(service.submitCustomer(PII)).resolves.toMatchObject({ status: "ACCEPTED" });
      expect(store.size()).toBe(0);
      expect(consoleSpy).toHaveBeenCalledWith(
        "Failed to write SEP-12 audit event",
        "SEP12_CUSTOMER_SUBMITTED"
      );
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("delegates GET and audits deletion success/failure", async () => {
    let deleteStatus = 204;
    const { transport, requests } = mockTransport((request) => {
      if (request.method === "GET") {
        return { status: 200, body: okCustomer("NEEDS_INFO") };
      }
      return { status: deleteStatus, body: "" };
    });
    const service = new Sep12KycService({
      client: makeClient(transport),
      actor: "user-actor",
      store: new EphemeralCustomerStore(),
      audit,
    });

    await expect(service.getCustomer({ type: "sep24" })).resolves.toMatchObject({
      status: "NEEDS_INFO",
    });
    await expect(service.deleteCustomer("customer-123")).resolves.toBeUndefined();
    expect(auditCalls[0].eventType).toBe("SEP12_CUSTOMER_DELETED");

    deleteStatus = 401;
    await expectSep12Error(service.deleteCustomer("customer-123"), "ANCHOR_AUTH_REQUIRED");
    expect(auditCalls[1].eventType).toBe("SEP12_CUSTOMER_DELETE_FAILED");
    expect(auditCalls[1].metadata).toEqual({ errorCode: "ANCHOR_AUTH_REQUIRED" });
    expect(requests.map((request) => request.method)).toEqual(["GET", "DELETE", "DELETE"]);
  });

  it("rejects a missing audit actor", () => {
    const client = makeClient(async () => ({ status: 200, body: okCustomer() }));
    expect(
      () => new Sep12KycService({ client, actor: " ", audit })
    ).toThrow(Sep12Error);
  });
});
