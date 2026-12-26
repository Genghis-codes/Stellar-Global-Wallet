/** GET / DELETE /api/v1/me/data — GDPR export and erasure for the caller only. */
import express from "express";
import request from "supertest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createPrivacyRouter, PrivacyDeps } from "../../src/routes/privacy";
import { errorHandler } from "../../src/middleware/errorHandler";
import { generateAccessToken } from "../../src/utils/jwt";

const ALICE = StellarSdk.Keypair.random().publicKey();
const BOB = StellarSdk.Keypair.random().publicKey();

function build() {
  const deps: jest.Mocked<PrivacyDeps> = {
    exportData: jest.fn(async () => ({ devices: [{ account: ALICE, platform: "web" }] })),
    deleteData: jest.fn(async () => ({ devices: 1, contacts: 2 })),
    revokeSessions: jest.fn(async () => 1),
    audit: jest.fn(async () => undefined),
  };
  const app = express();
  app.use(express.json());
  app.use("/api/v1/me/data", createPrivacyRouter(deps));
  app.use(errorHandler);
  return { app, deps };
}

const bearer = (acct: string) => `Bearer ${generateAccessToken(acct)}`;

beforeAll(() => jest.spyOn(console, "error").mockImplementation(() => undefined));

describe("GDPR data rights", () => {
  it("exports the caller's own data as a no-store download and audits it", async () => {
    const { app, deps } = build();
    const res = await request(app).get("/api/v1/me/data").set("Authorization", bearer(ALICE)).expect(200);
    expect(deps.exportData).toHaveBeenCalledWith(ALICE);
    expect(res.body.account).toBe(ALICE);
    expect(res.body.data.devices).toHaveLength(1);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-disposition"]).toContain("attachment");
    expect(deps.audit).toHaveBeenCalledWith("GDPR_EXPORT", ALICE);
  });

  it("erases only after the caller confirms with their own address, then revokes sessions", async () => {
    const { app, deps } = build();
    await request(app).delete("/api/v1/me/data").set("Authorization", bearer(ALICE)).send({}).expect(400);
    await request(app).delete("/api/v1/me/data").set("Authorization", bearer(ALICE)).send({ confirm: BOB }).expect(400);
    expect(deps.deleteData).not.toHaveBeenCalled();

    const res = await request(app)
      .delete("/api/v1/me/data")
      .set("Authorization", bearer(ALICE))
      .send({ confirm: ALICE })
      .expect(200);
    expect(res.body).toEqual({ erased: true, removed: { devices: 1, contacts: 2 } });
    expect(deps.deleteData).toHaveBeenCalledWith(ALICE);
    expect(deps.revokeSessions).toHaveBeenCalledWith(ALICE);
    expect(deps.audit).toHaveBeenCalledWith("GDPR_ERASE", ALICE, { removed: { devices: 1, contacts: 2 } });
  });

  it("requires authentication", async () => {
    const { app, deps } = build();
    await request(app).get("/api/v1/me/data").expect(401);
    await request(app).delete("/api/v1/me/data").send({ confirm: ALICE }).expect(401);
    expect(deps.exportData).not.toHaveBeenCalled();
    expect(deps.deleteData).not.toHaveBeenCalled();
  });
});
