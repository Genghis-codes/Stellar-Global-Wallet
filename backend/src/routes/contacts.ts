import { Router } from "express";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { rawPool, TransactionalPool, withAccountContext } from "../db";
import { ValidationError } from "../errors/appError";
import { jwtAuth } from "../middleware/jwtAuth";
import { requireAccountMatch } from "../middleware/requireAccountMatch";

/**
 * Address book sync for the web app (frontend/src/lib/contacts).
 *
 *   GET    /api/accounts/:account/contacts      -> { contacts: Contact[] }
 *   PUT    /api/accounts/:account/contacts/:id  -> Contact (upsert, last write wins)
 *   DELETE /api/accounts/:account/contacts/:id  -> 204 (idempotent)
 *
 * Every route requires a JWT whose subject is `:account`; rows live in the
 * `contacts` table (migration 001) under row-level security.
 */

export const MAX_CONTACTS = 500;
const FEDERATION_ADDRESS = /^[^*\s]{1,64}\*[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

export const contactSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "id must be 1-64 letters, digits, '-' or '_'"),
    name: z.string().trim().min(1).max(64),
    address: z
      .string()
      .trim()
      .max(256)
      .refine(
        (a) =>
          StrKey.isValidEd25519PublicKey(a) || StrKey.isValidMed25519PublicKey(a) || FEDERATION_ADDRESS.test(a),
        "address must be a G..., M... or federation (name*domain) address"
      ),
    memoType: z.enum(["none", "text", "id", "hash"]),
    memo: z.string().max(64),
    note: z.string().max(280),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type Contact = z.infer<typeof contactSchema>;

export interface ContactsStore {
  list(account: string): Promise<Contact[]>;
  /** Insert or replace; an older `updatedAt` never overwrites a newer row. Returns the stored row. */
  upsert(account: string, contact: Contact): Promise<Contact>;
  remove(account: string, id: string): Promise<void>;
}

interface ContactRow {
  id: string;
  name: string;
  address: string;
  memo_type: Contact["memoType"];
  memo: string;
  note: string;
  created_at: Date;
  updated_at: Date;
}

function fromRow(row: ContactRow): Contact {
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    memoType: row.memo_type,
    memo: row.memo,
    note: row.note,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

const COLUMNS = "id, name, address, memo_type, memo, note, created_at, updated_at";

export class PgContactsStore implements ContactsStore {
  constructor(private readonly db: TransactionalPool = rawPool) {}

  list(account: string): Promise<Contact[]> {
    return withAccountContext(
      account,
      async (tx) => {
        const { rows } = await tx.query<ContactRow>(
          `SELECT ${COLUMNS} FROM contacts WHERE account = $1 ORDER BY lower(name), id`,
          [account]
        );
        return rows.map(fromRow);
      },
      this.db
    );
  }

  upsert(account: string, c: Contact): Promise<Contact> {
    return withAccountContext(
      account,
      async (tx) => {
        const existing = await tx.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM contacts WHERE account = $1 AND id <> $2",
          [account, c.id]
        );
        if (Number(existing.rows[0]?.n ?? 0) >= MAX_CONTACTS) {
          throw new ValidationError(
            [{ path: "id", message: `The address book is full (${MAX_CONTACTS} contacts).` }],
            "Address book is full"
          );
        }
        const { rows } = await tx.query<ContactRow>(
          `INSERT INTO contacts (account, id, name, address, memo_type, memo, note, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (account, id) DO UPDATE
             SET name = EXCLUDED.name, address = EXCLUDED.address, memo_type = EXCLUDED.memo_type,
                 memo = EXCLUDED.memo, note = EXCLUDED.note, updated_at = EXCLUDED.updated_at
             WHERE contacts.updated_at <= EXCLUDED.updated_at
           RETURNING ${COLUMNS}`,
          [account, c.id, c.name, c.address, c.memoType, c.memo, c.note, c.createdAt, c.updatedAt]
        );
        if (rows[0]) return fromRow(rows[0]);
        // The stored row is newer: keep it and hand it back so the client merges it.
        const current = await tx.query<ContactRow>(
          `SELECT ${COLUMNS} FROM contacts WHERE account = $1 AND id = $2`,
          [account, c.id]
        );
        return fromRow(current.rows[0]!);
      },
      this.db
    );
  }

  async remove(account: string, id: string): Promise<void> {
    await withAccountContext(
      account,
      (tx) => tx.query("DELETE FROM contacts WHERE account = $1 AND id = $2", [account, id]),
      this.db
    );
  }
}

function parseContact(body: unknown, id: string): Contact {
  const result = contactSchema.safeParse(body);
  if (!result.success) {
    throw new ValidationError(
      result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
      "Invalid contact"
    );
  }
  if (result.data.id !== id) {
    throw new ValidationError([{ path: "id", message: "body id must match the URL" }], "Invalid contact");
  }
  return result.data;
}

const pathAccount = (req: { params: Record<string, string | string[] | undefined> }): string => {
  const value = req.params.account;
  return typeof value === "string" ? value : "";
};

export function createContactsRouter(store: ContactsStore = new PgContactsStore()): Router {
  const router = Router();
  const scoped = [jwtAuth, requireAccountMatch(pathAccount)];

  router.get("/:account/contacts", ...scoped, async (req, res, next) => {
    try {
      res.json({ contacts: await store.list(pathAccount(req)) });
    } catch (err) {
      next(err);
    }
  });

  router.put("/:account/contacts/:id", ...scoped, async (req, res, next) => {
    try {
      const contact = parseContact(req.body, String(req.params.id));
      res.json(await store.upsert(pathAccount(req), contact));
    } catch (err) {
      next(err);
    }
  });

  router.delete("/:account/contacts/:id", ...scoped, async (req, res, next) => {
    try {
      await store.remove(pathAccount(req), String(req.params.id));
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
