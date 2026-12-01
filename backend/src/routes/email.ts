/**
 * Email notification routes (#90, #93).
 *
 * POST /api/v1/me/email         — submit/re-submit email for verification
 * POST /api/v1/me/email/verify  — confirm a verification token from the link
 * GET  /api/v1/me/email         — verified email, plus any address awaiting confirmation
 * PUT  /api/v1/me/email         — change the email (old one stays until the new one is verified)
 * DELETE /api/v1/me/email       — remove the email (stops email alerts)
 *
 * Locale-aware: uses req.locale (set by localeMiddleware) so error messages
 * and email content respect the caller's Accept-Language header (#93).
 */

import { Router } from "express";
import { body } from "express-validator";
import { withAccountContext } from "../db";
import { jwtAuth } from "../middleware/jwtAuth";
import { assertValidRequest } from "../middleware/requestValidation";
import { NotFoundError } from "../errors/appError";
import {
  sendVerificationEmail,
  verifyToken,
  getEmailStatus,
  requestEmailChange,
  removeEmail,
} from "../services/emailVerification";

export const emailRouter = Router();

emailRouter.use(jwtAuth);

/** POST /api/v1/me/email — register or re-register an email for verification. */
emailRouter.post(
  "/",
  body("email").isEmail().normalizeEmail().withMessage("email must be a valid email address"),
  async (req, res, next) => {
    try {
      assertValidRequest(req);
      const { email } = req.body as { email: string };
      const account = req.user!.sub;
      const locale = req.locale ?? "en";

      await withAccountContext(account, (tx) =>
        sendVerificationEmail(account, email, locale, tx)
      );
      res.status(202).json({
        message: "Verification email sent. Please check your inbox.",
      });
    } catch (err) {
      next(err);
    }
  }
);

/** POST /api/v1/me/email/verify — confirm the token from the link. */
emailRouter.post(
  "/verify",
  body("token").isString().notEmpty().withMessage("token is required"),
  async (req, res, next) => {
    try {
      assertValidRequest(req);
      const { token } = req.body as { token: string };
      const { email } = await verifyToken(token, undefined, req.user!.sub);
      res.json({ message: "Email verified successfully.", email });
    } catch (err) {
      next(err);
    }
  }
);

/** GET /api/v1/me/email — return the verified email or null. */
emailRouter.get("/", async (req, res, next) => {
  try {
    const account = req.user!.sub;
    res.json(await withAccountContext(account, (tx) => getEmailStatus(account, tx)));
  } catch (err) {
    next(err);
  }
});

/** PUT /api/v1/me/email — change the address; confirm via the link sent to it. */
emailRouter.put(
  "/",
  body("email").isEmail().normalizeEmail().withMessage("email must be a valid email address"),
  async (req, res, next) => {
    try {
      assertValidRequest(req);
      const account = req.user!.sub;
      const { pendingEmail } = await withAccountContext(account, (tx) =>
        requestEmailChange(account, (req.body as { email: string }).email, req.locale ?? "en", tx)
      );
      res.status(202).json({
        message: "Verification email sent to the new address. The current address stays active until it is confirmed.",
        pendingEmail,
      });
    } catch (err) {
      next(err);
    }
  }
);

/** DELETE /api/v1/me/email — remove the email address entirely. */
emailRouter.delete("/", async (req, res, next) => {
  try {
    const account = req.user!.sub;
    const removed = await withAccountContext(account, (tx) => removeEmail(account, tx));
    if (!removed) throw new NotFoundError("No email address on file", "NOT_FOUND");
    res.json({ message: "Email removed", email: null });
  } catch (err) {
    next(err);
  }
});
