import request from "supertest";
import express from "express";
import { createSessionsRouter } from "../../src/routes/sessions";
import { authRouter } from "../../src/routes/auth";
import { errorHandler } from "../../src/middleware/errorHandler";
import {
  closeRefreshTokenStore,
  generateTokenPair,
  revokeAllSessions,
} from "../../src/utils/jwt";

// Real Redis (REDIS_URL), like tests/utils/jwt.test.ts: the routes and
// jwtAuth must see the same session state the store writes.
const account = "G".padEnd(55, "S") + "1";

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/auth", authRouter);
  app.use("/api/v1/me/sessions", createSessionsRouter());
  app.use(errorHandler);
  return app;
}

describe("/api/v1/me/sessions and refresh-token reuse", () => {
  const app = buildApp();

  afterEach(async () => {
    await revokeAllSessions(account);
  });

  afterAll(async () => {
    await closeRefreshTokenStore();
  });

  it("requires authentication", async () => {
    await request(app).get("/api/v1/me/sessions").expect(401);
    await request(app).delete("/api/v1/me/sessions").expect(401);
  });

  it("lists the caller's sessions and marks the current one", async () => {
    const current = await generateTokenPair(account, { userAgent: "laptop" });
    const other = await generateTokenPair(account, { userAgent: "phone" });

    const res = await request(app)
      .get("/api/v1/me/sessions")
      .set("Authorization", `Bearer ${current.accessToken}`)
      .expect(200);

    const byId = Object.fromEntries(res.body.sessions.map((s: { id: string }) => [s.id, s]));
    expect(Object.keys(byId).sort()).toEqual([current.sessionId, other.sessionId].sort());
    expect(byId[current.sessionId]).toMatchObject({ userAgent: "laptop", current: true });
    expect(byId[other.sessionId]).toMatchObject({ userAgent: "phone", current: false });
    expect(byId[current.sessionId].ipHash).toBeUndefined();
  });

  it("revokes one session; its access token stops working", async () => {
    const current = await generateTokenPair(account);
    const other = await generateTokenPair(account);

    await request(app)
      .delete(`/api/v1/me/sessions/${other.sessionId}`)
      .set("Authorization", `Bearer ${current.accessToken}`)
      .expect(204);

    const res = await request(app)
      .get("/api/v1/me/sessions")
      .set("Authorization", `Bearer ${other.accessToken}`)
      .expect(401);
    expect(res.body.error.code).toBe("SESSION_REVOKED");
  });

  it("404s for a session that is not the caller's, and 400s for a bad id", async () => {
    const mine = await generateTokenPair(account);
    const theirs = await generateTokenPair("G".padEnd(55, "T") + "2");

    await request(app)
      .delete(`/api/v1/me/sessions/${theirs.sessionId}`)
      .set("Authorization", `Bearer ${mine.accessToken}`)
      .expect(404);
    await request(app)
      .delete("/api/v1/me/sessions/not-a-uuid")
      .set("Authorization", `Bearer ${mine.accessToken}`)
      .expect(400);

    await revokeAllSessions("G".padEnd(55, "T") + "2");
  });

  it("revoke-all keeps the current session", async () => {
    const current = await generateTokenPair(account);
    await generateTokenPair(account);
    await generateTokenPair(account);

    const res = await request(app)
      .delete("/api/v1/me/sessions")
      .set("Authorization", `Bearer ${current.accessToken}`)
      .expect(200);
    expect(res.body.revoked).toBe(2);

    const list = await request(app)
      .get("/api/v1/me/sessions")
      .set("Authorization", `Bearer ${current.accessToken}`)
      .expect(200);
    expect(list.body.sessions.map((s: { id: string }) => s.id)).toEqual([current.sessionId]);
  });

  it("POST /auth/refresh with a rotated token returns TOKEN_REUSE_DETECTED and kills the family", async () => {
    const login = await generateTokenPair(account);

    const first = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: login.refreshToken })
      .expect(200);

    const replay = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: login.refreshToken })
      .expect(401);
    expect(replay.body.error.code).toBe("TOKEN_REUSE_DETECTED");

    // The legitimate holder's newer refresh and access tokens are dead too.
    const next = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: first.body.refreshToken })
      .expect(401);
    expect(next.body.error.code).toBe("REFRESH_TOKEN_INVALID");
    await request(app)
      .get("/api/v1/me/sessions")
      .set("Authorization", `Bearer ${first.body.accessToken}`)
      .expect(401);
  });

  it("an unknown refresh token is REFRESH_TOKEN_INVALID, not reuse", async () => {
    const res = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: "never-issued" })
      .expect(401);
    expect(res.body.error.code).toBe("REFRESH_TOKEN_INVALID");
  });
});
