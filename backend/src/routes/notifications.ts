import { NextFunction, Request, Response, Router } from "express";
import { body, query } from "express-validator";
import { jwtAuth } from "../middleware/jwtAuth";
import { assertValidRequest, rejectUnknownBodyFields } from "../middleware/requestValidation";
import { AppError, UnauthorizedError } from "../errors/appError";
import { NotificationCenter, notificationCenter } from "../services/notifications";

/** Heartbeat comment interval: keeps proxies from closing an idle stream. */
export const SSE_HEARTBEAT_MS = 25_000;

/**
 * In-app notifications for the signed-in account.
 *
 *   GET  /                 feed (newest first): ?limit=1..100&before=<id>&unread=true
 *   POST /read             { ids: [...] } or { all: true }
 *   POST /stream-ticket    single-use 60 s ticket for EventSource
 *   GET  /stream           SSE (Authorization header, or ?ticket=)
 */
export function createNotificationsRouter(
  center: NotificationCenter = notificationCenter,
  heartbeatMs: number = SSE_HEARTBEAT_MS
): Router {
  const router = Router();

  // The stream accepts a ticket instead of a header (EventSource can't set
  // headers); everything else is JWT-only.
  router.get(
    "/stream",
    (req: Request, res: Response, next: NextFunction) => {
      const ticket = typeof req.query.ticket === "string" ? req.query.ticket : undefined;
      if (!ticket) return jwtAuth(req, res, next);
      const account = center.redeemStreamTicket(ticket);
      if (!account) {
        next(new UnauthorizedError("Stream ticket is invalid or expired", "TOKEN_INVALID"));
        return;
      }
      req.user = { sub: account } as Request["user"];
      next();
    },
    async (req, res, next) => {
      const account = req.user!.sub;
      let unreadCount = 0;
      try {
        const store = center.getStore();
        await store.subscribe(account);
        unreadCount = await store.unreadCount(account);
      } catch (err) {
        next(err);
        return;
      }

      const stop = center.listen(account, (n) => {
        res.write(`id: ${n.id}\nevent: notification\ndata: ${JSON.stringify(n)}\n\n`);
      });
      if (!stop) {
        next(
          new AppError("Too many open notification streams for this account", {
            code: "RATE_LIMITED",
            status: 429,
            retryable: true,
          })
        );
        return;
      }

      res.status(200).set({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();
      res.write(`retry: 5000\nevent: ready\ndata: ${JSON.stringify({ unreadCount })}\n\n`);

      const heartbeat = setInterval(() => res.write(`: ping\n\n`), heartbeatMs);
      heartbeat.unref?.();
      req.on("close", () => {
        clearInterval(heartbeat);
        stop();
      });
    }
  );

  router.use(jwtAuth);

  router.get(
    "/",
    query("limit").optional().isInt({ min: 1, max: 100 }).withMessage("limit must be 1-100").toInt(),
    query("before").optional().matches(/^[1-9]\d{0,18}$/).withMessage("before must be a notification id"),
    query("unread").optional().isIn(["true", "false"]).withMessage('unread must be "true" or "false"'),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const account = req.user!.sub;
        const store = center.getStore();
        const limit = (req.query.limit as unknown as number | undefined) ?? 20;
        await store.subscribe(account);
        const [items, unreadCount] = await Promise.all([
          store.list(account, {
            limit,
            before: req.query.before as string | undefined,
            unreadOnly: req.query.unread === "true",
          }),
          store.unreadCount(account),
        ]);
        res.json({
          items,
          unreadCount,
          nextCursor: items.length === limit ? items[items.length - 1].id : null,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/read",
    rejectUnknownBodyFields(["ids", "all"]),
    body("ids").optional().isArray({ min: 1, max: 100 }).withMessage("ids must be 1-100 notification ids"),
    body("ids.*").matches(/^[1-9]\d{0,18}$/).withMessage("ids must be notification ids"),
    body("all").optional().isBoolean({ strict: true }).withMessage("all must be true"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { ids, all } = req.body as { ids?: string[]; all?: boolean };
        if (!ids && all !== true) {
          throw new AppError("Send ids or all: true", { code: "VALIDATION_ERROR", status: 400 });
        }
        const account = req.user!.sub;
        const store = center.getStore();
        const updated = await store.markRead(account, all === true ? "all" : ids!);
        res.json({ updated, unreadCount: await store.unreadCount(account) });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post("/stream-ticket", (req, res) => {
    res.status(201).json(center.issueStreamTicket(req.user!.sub));
  });

  return router;
}
