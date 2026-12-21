import { Router } from "express";
import { body, param, query } from "express-validator";
import { Account, MuxedAccount } from "@stellar/stellar-sdk";
import { assertValidRequest } from "../middleware/requestValidation";
import { StellarService } from "../services/stellar";
import { getUnifiedActivityFeed } from "../services/activityFeed";
import { isGAddress, publicKeyMessage } from "../utils/stellarAddress";
import { AppError } from "../errors/appError";
import { jwtAuth } from "../middleware/jwtAuth";
import { requireAccountMatch } from "../middleware/requireAccountMatch";
import { isValidMuxedId } from "../utils/muxed";
import { computeMultisigInfo, computeReserveBreakdown, spendableBalance } from "../services/accountInfo";
import { MAX_EXPORT_RANGE_MS, streamTransactionCsv } from "../services/transactionExport";
import { buildAccountClose, buildClaimableBalanceClaim, buildClaimableBalanceReclaim, listClaimableBalances } from "../services/claimableBalances";
import { isValidClaimableBalanceId } from "../utils/claimableBalanceId";
import { hasPaymentFilters } from "../services/paymentFilters";
import {
  parsePaymentFilters,
  validateAssetFilter,
  validateDateRange,
  validatePaymentDirectionFilter,
  validatePaymentTypeFilter,
} from "../validation/historyQuery";

// #24 — shared cursor pagination contract. `cursor` is an opaque paging token
// (e.g. a Horizon cursor) that is passed through untouched; `limit` is capped
// at MAX_PAGE_LIMIT. Lists respond with `items` + `nextCursor`.
export const MAX_PAGE_LIMIT = 100;
export const DEFAULT_PAGE_LIMIT = 20;

export interface PageQuery {
  cursor?: string;
  limit?: number;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * Build a `Page<T>` from a list of items and the opaque next-page token.
 * The cursor is never parsed — it is forwarded verbatim to the caller.
 */
export function paginate<T>(items: T[], nextCursor: string | null | undefined): Page<T> {
  return {
    items,
    nextCursor: nextCursor ?? null,
  };
}

/**
 * Validate and normalise a `PageQuery` from raw request query params.
 * Throws a 400 `VALIDATION_ERROR` when `limit` exceeds MAX_PAGE_LIMIT.
 */
export function parsePageQuery(raw: { cursor?: unknown; limit?: unknown }): PageQuery {
  const limit = raw.limit === undefined ? undefined : Number(raw.limit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT)) {
    throw new AppError("limit must be an integer between 1 and 100", {
      code: "VALIDATION_ERROR",
      status: 400,
    });
  }
  const cursor = typeof raw.cursor === "string" && raw.cursor.length > 0 ? raw.cursor : undefined;
  return { cursor, limit };
}

/**
 * #439 — opaque pagination token for the merged activity feed.
 *
 * The feed merges multiple sources (payments, transactions, claimable
 * balances, …) so a raw per-source cursor is not enough to resume without
 * duplicates or gaps. The token encodes the last emitted item's sort key
 * (timestamp + id) and is HMAC-signed so tampered tokens are rejected.
 */
export interface ActivityCursorPayload {
  /** ISO-8601 timestamp of the last item emitted on the previous page. */
  t: string;
  /** Stable id of the last item emitted on the previous page. */
  id: string;
}

const ACTIVITY_CURSOR_SECRET = process.env.ACTIVITY_CURSOR_SECRET ?? "activity-cursor-dev-secret";

function signActivityCursor(encoded: string): string {
  // Lazy import keeps the crypto dependency local to cursor handling.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createHmac } = require("crypto") as typeof import("crypto");
  return createHmac("sha256", ACTIVITY_CURSOR_SECRET).update(encoded).digest("base64url");
}

export function encodeActivityCursor(payload: ActivityCursorPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${encoded}.${signActivityCursor(encoded)}`;
}

export function decodeActivityCursor(token: string): ActivityCursorPayload {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new AppError("invalid pagination cursor", { code: "VALIDATION_ERROR", status: 400 });
  }
  const [encoded, signature] = parts;
  const expected = signActivityCursor(encoded);
  if (signature.length !== expected.length || !timingSafeEqualStr(signature, expected)) {
    throw new AppError("invalid pagination cursor", { code: "VALIDATION_ERROR", status: 400 });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new AppError("invalid pagination cursor", { code: "VALIDATION_ERROR", status: 400 });
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as ActivityCursorPayload).t !== "string" ||
    typeof (parsed as ActivityCursorPayload).id !== "string"
  ) {
    throw new AppError("invalid pagination cursor", { code: "VALIDATION_ERROR", status: 400 });
  }
  return parsed as ActivityCursorPayload;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** type / asset / direction / since / until query filters (payments, activity). */
const paymentFilterValidators = [
  query("type").optional().custom(validatePaymentTypeFilter),
  query("asset").optional().custom(validateAssetFilter),
  query("direction").optional().custom(validatePaymentDirectionFilter),
  query("since").optional().isISO8601({ strict: true }).withMessage("since must be an ISO-8601 date"),
  query("until")
    .optional()
    .isISO8601({ strict: true })
    .withMessage("until must be an ISO-8601 date")
    .bail()
    .custom((until: unknown, meta: { req: { query?: Record<string, unknown> } }) => validateDateRange(until, meta.req.query?.since)),
];

// #468 — backend address book. Contacts are scoped to the authenticated
// account (the `:publicKey` path segment must match the JWT subject via
// `requireAccountMatch`). Updates are optimistic-concurrency controlled with a
// monotonic `version`; a stale `version` yields 409 `CONTACT_CONFLICT` so two
// clients editing the same contact cannot silently clobber each other.
export const CONTACT_NAME_MAX = 100;
export const CONTACT_MEMO_MAX = 28;
export const CONTACT_NOTE_MAX = 500;

export interface ContactRecord {
  id: string;
  publicKey: string;
  name: string;
  address: string;
  memo?: string;
  note?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ContactInput {
  name: string;
  address: string;
  memo?: string;
  note?: string;
}

export interface ContactUpdateInput {
  name?: string;
  address?: string;
  memo?: string;
  note?: string;
  version?: number;
}

export interface AddressBookStore {
  list(publicKey: string): Promise<ContactRecord[]>;
  get(publicKey: string, id: string): Promise<ContactRecord | undefined>;
  create(publicKey: string, input: ContactInput): Promise<ContactRecord>;
  update(publicKey: string, id: string, input: ContactUpdateInput): Promise<ContactRecord>;
  remove(publicKey: string, id: string): Promise<boolean>;
}

function newContactId(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { randomUUID } = require("crypto") as typeof import("crypto");
  return randomUUID();
}

/**
 * Default in-memory address-book store. Production wiring should inject a
 * persistent implementation; this keeps the router self-contained and
 * testable without external dependencies.
 */
export function createInMemoryAddressBookStore(): AddressBookStore {
  const byAccount = new Map<string, Map<string, ContactRecord>>();

  const bucket = (publicKey: string): Map<string, ContactRecord> => {
    let map = byAccount.get(publicKey);
    if (!map) {
      map = new Map<string, ContactRecord>();
      byAccount.set(publicKey, map);
    }
    return map;
  };

  return {
    async list(publicKey) {
      return Array.from(bucket(publicKey).values()).sort((a, b) => a.name.localeCompare(b.name));
    },
    async get(publicKey, id) {
      return bucket(publicKey).get(id);
    },
    async create(publicKey, input) {
      const now = new Date().toISOString();
      const record: ContactRecord = {
        id: newContactId(),
        publicKey,
        name: input.name,
        address: input.address,
        memo: input.memo,
        note: input.note,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      bucket(publicKey).set(record.id, record);
      return record;
    },
    async update(publicKey, id, input) {
      const map = bucket(publicKey);
      const existing = map.get(id);
      if (!existing) {
        throw new AppError("contact not found", { code: "CONTACT_NOT_FOUND", status: 404 });
      }
      if (input.version !== undefined && input.version !== existing.version) {
        throw new AppError("contact was modified by another client", {
          code: "CONTACT_CONFLICT",
          status: 409,
        });
      }
      const updated: ContactRecord = {
        ...existing,
        name: input.name ?? existing.name,
        address: input.address ?? existing.address,
        memo: input.memo ?? existing.memo,
        note: input.note ?? existing.note,
        version: existing.version + 1,
        updatedAt: new Date().toISOString(),
      };
      map.set(id, updated);
      return updated;
    },
    async remove(publicKey, id) {
      return bucket(publicKey).delete(id);
    },
  };
}

const contactNameValidator = body("name")
  .isString()
  .withMessage("name must be a string")
  .bail()
  .trim()
  .isLength({ min: 1, max: CONTACT_NAME_MAX })
  .withMessage(`name must be between 1 and ${CONTACT_NAME_MAX} characters`);

const contactAddressValidator = body("address")
  .isString()
  .withMessage("address must be a string")
  .bail()
  .custom(isGAddress)
  .withMessage(publicKeyMessage);

const contactMemoValidator = body("memo")
  .optional()
  .isString()
  .withMessage("memo must be a string")
  .bail()
  .isLength({ max: CONTACT_MEMO_MAX })
  .withMessage(`memo must be at most ${CONTACT_MEMO_MAX} characters`);

const contactNoteValidator = body("note")
  .optional()
  .isString()
  .withMessage("note must be a string")
  .bail()
  .isLength({ max: CONTACT_NOTE_MAX })
  .withMessage(`note must be at most ${CONTACT_NOTE_MAX} characters`);

export function createAddressBookRouter(store: AddressBookStore = createInMemoryAddressBookStore()): Router {
  const router = Router();

  const accountParam = param("publicKey").custom(isGAddress).withMessage(publicKeyMessage);

  router.get(
    "/:publicKey/contacts",
    jwtAuth,
    requireAccountMatch((req) => req.params.publicKey),
    accountParam,
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const items = await store.list(req.params.publicKey);
        res.json({ items });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/:publicKey/contacts",
    jwtAuth,
    requireAccountMatch((req) => req.params.publicKey),
    accountParam,
    contactNameValidator,
    contactAddressValidator,
    contactMemoValidator,
    contactNoteValidator,
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const record = await store.create(req.params.publicKey, {
          name: req.body.name,
          address: req.body.address,
          memo: req.body.memo,
          note: req.body.note,
        });
        res.status(201).json(record);
      } catch (err) {
        next(err);
      }
    }
  );

  router.put(
    "/:publicKey/contacts/:contactId",
    jwtAuth,
    requireAccountMatch((req) => req.params.publicKey),
    accountParam,
    param("contactId").isString().isLength({ min: 1 }).withMessage("contactId is required"),
    body("name").optional().isString().trim().isLength({ min: 1, max: CONTACT_NAME_MAX }).withMessage(`name must be between 1 and ${CONTACT_NAME_MAX} characters`),
    body("address").optional().isString().custom(isGAddress).withMessage(publicKeyMessage),
    contactMemoValidator,
    contactNoteValidator,
    body("version").optional().isInt({ min: 1 }).withMessage("version must be a positive integer").toInt(),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const record = await store.update(req.params.publicKey, req.params.contactId, {
          name: req.body.name,
          address: req.body.address,
          memo: req.body.memo,
          note: req.body.note,
          version: req.body.version,
        });
        res.json(record);
      } catch (err) {
        next(err);
      }
    }
  );

  router.delete(
    "/:publicKey/contacts/:contactId",
    jwtAuth,
    requireAccountMatch((req) => req.params.publicKey),
    accountParam,
    param("contactId").isString().isLength({ min: 1 }).withMessage("contactId is required"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const removed = await store.remove(req.params.publicKey, req.params.contactId);
        if (!removed) {
          throw new AppError("contact not found", { code: "CONTACT_NOT_FOUND", status: 404 });
        }
        res.status(204).send();
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

export function createAccountRouter(stellar: StellarService): Router {
  const accountRouter = Router();

  accountRouter.get(
    "/:publicKey",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const account = await stellar.getAccount(req.params.publicKey);
        res.json(account);
      } catch (err) {
        next(err);
      }
    }
  );

  accountRouter.get(
    "/:publicKey/balances",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const balances = await stellar.getBalances(req.params.publicKey);
        res.json({ balances });
      } catch (err) {
        next(err);
      }
    }
  );

  // #72 — multisig signers, weights, thresholds and per-level reachability
  // in a UI-ready shape for the multisig screen.
  accountRouter.get(
    "/:publicKey/signers",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const account = await stellar.getAccount(req.params.publicKey);
        res.json(computeMultisigInfo(account));
      } catch (err) {
        next(err);
      }
    }
  );

  // #70 — reserve breakdown so clients can show spendable vs reserved.
  accountRouter.get(
    "/:publicKey/reserves",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const account = await stellar.getAccount(req.params.publicKey);
        const reserves = computeReserveBreakdown(account);
        const balances = account.balances.map((b) => ({
          ...b,
          spendable: spendableBalance(b, reserves),
        }));
        res.json({ reserves, balances });
      } catch (err) {
        next(err);
      }
    }
  );

  // #71 — generate a muxed (M...) address for a base account and id so
  // exchanges/custodial services can tag deposits.
  accountRouter.post(
    "/:publicKey/muxed",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    body("id")
      .exists({ checkNull: true })
      .bail()
      .custom(isValidMuxedId)
      .withMessage("id must be a non-negative integer within the uint64 range"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const id = BigInt(req.body.id).toString();
        const muxed = new MuxedAccount(new Account(req.params.publicKey, "0"), id);
        res.json({
          address: muxed.accountId(),
          baseAccount: req.params.publicKey,
          id,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  accountRouter.get(
    "/:publicKey/transactions",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    query("limit")
      .optional()
      .isInt({ min: 1, max: MAX_PAGE_LIMIT })
      .withMessage("limit must be an integer between 1 and 100")
      .toInt(),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { limit, cursor } = parsePageQuery({
          cursor: req.query.cursor,
          limit: req.query.limit,
        });
        const result = await stellar.getTransactions(req.params.publicKey, {
          limit: limit ?? DEFAULT_PAGE_LIMIT,
          cursor,
        });
        const page = paginate(result.transactions, result.next);
        res.json({
          ...page,
          // @deprecated — use `items` + `nextCursor`. Kept for one version.
          transactions: page.items,
          next: result.next,
          hasMore: result.hasMore,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // #62 — CSV statement export (tax/accounting). Streams rows page by page;
  // `from`/`to` are ISO-8601 timestamps, default to the last 365 days, and
  // may span at most MAX_EXPORT_RANGE_MS. Authenticated because statements
  // are a user-facing download, unlike the public read endpoints above.
  accountRouter.get(
    "/:publicKey/transactions/export.csv",
    jwtAuth,
    requireAccountMatch((req) => req.params.publicKey),
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    query("from").optional().isISO8601({ strict: true }).withMessage("from must be an ISO-8601 date"),
    query("to").optional().isISO8601({ strict: true }).withMessage("to must be an ISO-8601 date"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const to = req.query.to ? new Date(req.query.to as string) : new Date();
        const from = req.query.from
          ? new Date(req.query.from as string)
          : new Date(to.getTime() - 365 * 24 * 60 * 60 * 1000);

        if (from.getTime() > to.getTime()) {
          throw new AppError("from must be before to", {
            code: "INVALID_EXPORT_RANGE",
            status: 400,
          });
        }
        if (to.getTime() - from.getTime() > MAX_EXPORT_RANGE_MS) {
          throw new AppError("Export range must not exceed 1 year", {
            code: "EXPORT_RANGE_TOO_LARGE",
            status: 400,
            details: { maxRangeDays: 366 },
          });
        }

        await streamTransactionCsv(res, stellar, { publicKey: req.params.publicKey, from, to });
      } catch (err) {
        next(err);
      }
    }
  );

  // #105 — activity feed with suspicious-payment flags (dust, memo_url,
  // unknown_asset). Separate from GET /:publicKey/transactions (which stays
  // on Horizon's transaction-level records) because flagging needs the
  // per-payment amount/asset Horizon only returns from /payments.
  accountRouter.get(
    "/:publicKey/payments",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    query("limit")
      .optional()
      .isInt({ min: 1, max: MAX_PAGE_LIMIT })
      .withMessage("limit must be an integer between 1 and 100")
      .toInt(),
    ...paymentFilterValidators,
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { limit, cursor } = parsePageQuery({
          cursor: req.query.cursor,
          limit: req.query.limit,
        });
        const filters = parsePaymentFilters(req.query as Record<string, unknown>);
        const result = await stellar.getPaymentHistory(req.params.publicKey, {
          limit: limit ?? DEFAULT_PAGE_LIMIT,
          cursor,
          ...(hasPaymentFilters(filters) ? { filters } : {}),
        });
        const page = paginate(result.payments, result.next);
        res.json({
          ...page,
          ...(result.scanCapped ? { scanCapped: true } : {}),
          // @deprecated — use `items` + `nextCursor`. Kept for one version.
          payments: page.items,
          next: result.next,
          hasMore: result.hasMore,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // #288 — close wallet flow. Builds (and optionally simulates) the full
  // sequence: cancel offers, convert/send balances, remove trustlines,
  // remove signers/data, merge account. Authenticated: the sequence moves
  // funds and destroys the account.
  accountRouter.post(
    "/:publicKey/close/build",
    jwtAuth,
    requireAccountMatch((req) => req.params.publicKey),
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    body("destination")
      .exists({ checkNull: true })
      .bail()
      .custom(isGAddress)
      .withMessage(publicKeyMessage),
    body("dryRun").optional().isBoolean().withMessage("dryRun must be a boolean").toBoolean(),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const result = await buildAccountClose(stellar, {
          publicKey: req.params.publicKey,
          destination: req.body.destination,
          dryRun: req.body.dryRun === true,
        });
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  // #289 — claimable balances with evaluated predicates (claimable
  // now/after/before) so clients can show what is actionable.
  accountRouter.get(
    "/:publicKey/claimable-balances",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    query("limit")
      .optional()
      .isInt({ min: 1, max: MAX_PAGE_LIMIT })
      .withMessage("limit must be an integer between 1 and 100")
      .toInt(),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { limit, cursor } = parsePageQuery({
          cursor: req.query.cursor,
          limit: req.query.limit,
        });
        const result = await listClaimableBalances(stellar, {
          publicKey: req.params.publicKey,
          limit: limit ?? DEFAULT_PAGE_LIMIT,
          cursor,
        });
        const page = paginate(result.balances, result.next);
        res.json({ ...page, hasMore: result.hasMore });
      } catch (err) {
        next(err);
      }
    }
  );

  // #289 — build a claim transaction, creating the trustline first when the
  // account does not hold the asset yet.
  accountRouter.post(
    "/:publicKey/claimable-balances/:balanceId/claim/build",
    jwtAuth,
    requireAccountMatch((req) => req.params.publicKey),
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    param("balanceId").custom(isValidClaimableBalanceId).withMessage("balanceId must be a valid claimable balance id"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const result = await buildClaimableBalanceClaim(stellar, {
          publicKey: req.params.publicKey,
          balanceId: req.params.balanceId,
        });
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  // #289 — build a reclaim transaction for a balance this account sponsored
  // and whose claimant predicates are no longer satisfiable.
  accountRouter.post(
    "/:publicKey/claimable-balances/:balanceId/reclaim/build",
    jwtAuth,
    requireAccountMatch((req) => req.params.publicKey),
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    param("balanceId").custom(isValidClaimableBalanceId).withMessage("balanceId must be a valid claimable balance id"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const result = await buildClaimableBalanceReclaim(stellar, {
          publicKey: req.params.publicKey,
          balanceId: req.params.balanceId,
        });
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  // #79 — activity feed combining classic payments and Soroban contract
  // events, ordered newest first with a composite cursor.
  accountRouter.get(
    "/:publicKey/activity",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    query("limit")
      .optional()
      .isInt({ min: 1, max: MAX_PAGE_LIMIT })
      .withMessage("limit must be an integer between 1 and 100")
      .toInt(),
    ...paymentFilterValidators,
    query("source")
      .optional()
      .isIn(["payment", "contract_event"])
      .withMessage('source must be "payment" or "contract_event"'),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const filters = parsePaymentFilters(req.query as Record<string, unknown>);
        const result = await getUnifiedActivityFeed({
          stellar,
          publicKey: req.params.publicKey,
          limit: (req.query.limit as number | undefined) ?? DEFAULT_PAGE_LIMIT,
          cursor: req.query.cursor as string | undefined,
          ...(hasPaymentFilters(filters) ? { filters } : {}),
          ...(req.query.source ? { source: req.query.source as "payment" | "contract_event" } : {}),
        });
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return accountRouter;
}
