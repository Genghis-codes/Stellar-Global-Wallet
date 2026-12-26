/**
 * Session management for the signed-in account.
 *
 * GET    /me/sessions      — list the caller's active sessions
 * DELETE /me/sessions/:id  — revoke one session (404 if it is not the caller's)
 * DELETE /me/sessions      — revoke every session except the current one
 *
 * Sessions live in the Redis refresh-token store (utils/jwt). Revocation
 * applies on every instance at once because jwtAuth checks the session on
 * each request.
 */
import { Router } from "express";
import { param } from "express-validator";
import { jwtAuth } from "../middleware/jwtAuth";
import { assertValidRequest } from "../middleware/requestValidation";
import { NotFoundError } from "../errors/appError";
import { listSessions, revokeAllSessions, revokeSession } from "../utils/jwt";

export function createSessionsRouter(): Router {
  const router = Router();
  router.use(jwtAuth);

  router.get("/", async (req, res, next) => {
    try {
      const { sub, sessionId } = req.user!;
      const sessions = await listSessions(sub);
      res.json({
        sessions: sessions.map((s) => ({
          id: s.id,
          userAgent: s.userAgent,
          createdAt: s.createdAt,
          lastUsedAt: s.lastUsedAt,
          current: s.id === sessionId,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/", async (req, res, next) => {
    try {
      const { sub, sessionId } = req.user!;
      const revoked = await revokeAllSessions(sub, sessionId);
      res.json({ revoked });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/:id", param("id").isUUID(), async (req, res, next) => {
    try {
      assertValidRequest(req);
      const revoked = await revokeSession(req.user!.sub, String(req.params.id));
      if (!revoked) throw new NotFoundError("Session not found", "NOT_FOUND");
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
