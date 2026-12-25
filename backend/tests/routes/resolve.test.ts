/**
 * Tests for GET /api/v1/resolve (issue #433)
 *
 * resolve.ts resolves G.../M... addresses and federation names (name*domain).
 * FederationService is injected so tests never hit the network.
 */

import express from "express";
import * as StellarSdk from "@stellar/stellar-sdk";
import request from "supertest";
import { createResolveRouter } from "../../src/routes/resolve";
import { FederationService, ResolvedAddress } from "../../src/services/federation";
import { errorHandler } from "../../src/middleware/errorHandler";
import { AppError } from "../../src/errors/appError";

jest.mock("../../src/middleware/jwtAuth", () => ({
  jwtAuth: (req: any, _res: any, next: any) => {
    req.user = { sub: "test-account" };
    next();
  },
}));

const G_ADDRESS = StellarSdk.Keypair.random().publicKey();
// Muxed (M...) address for G_ADDRESS with id 1, built by the SDK so the checksum is real.
const M_ADDRESS = new StellarSdk.MuxedAccount(new StellarSdk.Account(G_ADDRESS, "0"), "1").accountId();

function buildApp(federation: Partial<FederationService> = {}) {
  const mockFederation = {
    resolveAddress: jest.fn(),
    ...federation,
  } as unknown as FederationService;
  const app = express();
  app.use(express.json());
  app.use("/api/v1/resolve", createResolveRouter(mockFederation));
  app.use(errorHandler);
  return { app, mockFederation };
}

describe("GET /api/v1/resolve", () => {
  it("resolves a G... address", async () => {
    const resolved: ResolvedAddress = { type: "account", accountId: G_ADDRESS, query: G_ADDRESS };
    const { app, mockFederation } = buildApp();
    (mockFederation.resolveAddress as jest.Mock).mockResolvedValue(resolved);

    const res = await request(app)
      .get(`/api/v1/resolve?q=${G_ADDRESS}`)
      .expect(200);

    expect(res.body.type).toBe("account");
    expect(res.body.accountId).toBe(G_ADDRESS);
    expect(mockFederation.resolveAddress).toHaveBeenCalledWith(G_ADDRESS);
  });

  it("resolves an M... muxed address", async () => {
    const resolved: ResolvedAddress = {
      type: "muxed",
      accountId: G_ADDRESS,
      muxedId: "1",
      muxedAddress: M_ADDRESS,
      query: M_ADDRESS,
    };
    const { app, mockFederation } = buildApp();
    (mockFederation.resolveAddress as jest.Mock).mockResolvedValue(resolved);

    const res = await request(app)
      .get(`/api/v1/resolve?q=${M_ADDRESS}`)
      .expect(200);

    expect(res.body.type).toBe("muxed");
    expect(res.body.accountId).toBe(G_ADDRESS);
  });

  it("resolves a federation address", async () => {
    const resolved: ResolvedAddress = {
      type: "federation",
      accountId: G_ADDRESS,
      memo: "pay-me",
      memoType: "text",
      query: "alice*example.com",
    };
    const { app, mockFederation } = buildApp();
    (mockFederation.resolveAddress as jest.Mock).mockResolvedValue(resolved);

    const res = await request(app)
      .get("/api/v1/resolve?q=alice*example.com")
      .expect(200);

    expect(res.body.type).toBe("federation");
    expect(res.body.memo).toBe("pay-me");
  });

  it("returns 400 when q is missing", async () => {
    const { app } = buildApp();
    const res = await request(app).get("/api/v1/resolve").expect(400);
    expect(res.body.error).toBeDefined();
  });

  it("returns 400 when q is not a valid Stellar/federation address", async () => {
    const { app } = buildApp();
    const res = await request(app)
      .get("/api/v1/resolve?q=not-an-address")
      .expect(400);
    expect(res.body.error).toBeDefined();
  });

  it("returns 400 when q exceeds 256 characters", async () => {
    const { app } = buildApp();
    const longQ = "a".repeat(257);
    const res = await request(app)
      .get(`/api/v1/resolve?q=${longQ}`)
      .expect(400);
    expect(res.body.error).toBeDefined();
  });

  it("returns 401 when no auth token is provided", async () => {
    // Use the real jwtAuth by not mocking it in this isolated sub-test app
    jest.resetModules();
    jest.dontMock("../../src/middleware/jwtAuth");
    const { errorHandler } = require("../../src/middleware/errorHandler");
    const { createResolveRouter: realCreate } = require("../../src/routes/resolve");
    const app2 = express();
    app2.use(express.json());
    app2.use("/api/v1/resolve", realCreate());
    app2.use(errorHandler);

    const res = await request(app2)
      .get(`/api/v1/resolve?q=${G_ADDRESS}`)
      .expect(401);
    expect(res.body.error).toBeDefined();
  });

  it("propagates service errors through the error handler", async () => {
    const { app, mockFederation } = buildApp();
    (mockFederation.resolveAddress as jest.Mock).mockRejectedValue(
      new AppError("Federation server down", { code: "FEDERATION_UNAVAILABLE", status: 502 })
    );

    const res = await request(app)
      .get("/api/v1/resolve?q=alice*example.com")
      .expect(502);
    expect(res.body.error.code).toBe("FEDERATION_UNAVAILABLE");
  });
});
