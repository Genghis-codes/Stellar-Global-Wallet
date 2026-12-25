import { Router } from "express";
import { deleteUserData, exportUserData } from "../db";
import { ValidationError } from "../errors/appError";
import { jwtAuth } from "../middleware/jwtAuth";
import { logAuditEvent } from "../services/auditLog";
import { revokeAllSessions } from "../utils/jwt";

export interface PrivacyDeps {
  exportData: (account: string) => Promise<Record<string, unknown[]>>;
  deleteData: (account: string) => Promise<Record<string, number>>;
  revokeSessions: (account: string) => Promise<unknown>;
  audit: (eventType: "GDPR_EXPORT" | "GDPR_ERASE", account: string, metadata?: Record<string, unknown>) => Promise<unknown>;
}

const defaultDeps: PrivacyDeps = {
  exportData: (account) => exportUserData(account),
  deleteData: (account) => deleteUserData(account),
  revokeSessions: (account) => revokeAllSessions(account),
  audit: (eventType, account, metadata = {}) => logAuditEvent(eventType, account, account, metadata),
};

/**
 * GDPR/CCPA data-subject rights for the signed-in account.
 *
 *   GET    /api/v1/me/data  — download every stored personal-data row (art. 15/20)
 *   DELETE /api/v1/me/data  — erase it (art. 17); body { "confirm": "<own G-address>" }
 *
 * On-chain data is public ledger state and cannot be erased; only what this
 * server stores is covered. The tamper-evident audit_log is kept (security
 * record, legitimate interest) and anonymised by the retention worker.
 */
export function createPrivacyRouter(deps: PrivacyDeps = defaultDeps): Router {
  const router = Router();
  router.use(jwtAuth);

  router.get("/", async (req, res, next) => {
    try {
      const account = req.user!.sub;
      const data = await deps.exportData(account);
      await deps.audit("GDPR_EXPORT", account);
      res
        .set("Cache-Control", "no-store")
        .set("Content-Disposition", `attachment; filename="globe-wallet-data-${account}.json"`)
        .json({ account, exportedAt: new Date().toISOString(), data });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/", async (req, res, next) => {
    try {
      const account = req.user!.sub;
      if (req.body?.confirm !== account) {
        throw new ValidationError(
          [{ path: "confirm", message: "Send your own account address as `confirm` to erase your data" }],
          "Erasure not confirmed"
        );
      }
      const removed = await deps.deleteData(account);
      await deps.revokeSessions(account);
      await deps.audit("GDPR_ERASE", account, { removed });
      res.json({ erased: true, removed });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
