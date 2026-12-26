/**
 * In-app notification feed + live stream.
 *
 * Producers (payment notifier, recovery notifier, pending multisig routes)
 * call `notificationCenter.notify(account, ...)`. Each notification is
 * stored in `notifications` (the feed behind GET /me/notifications) and
 * fanned out to the account's open SSE streams in this process.
 *
 * An account becomes "subscribed" the first time it reads its feed or opens
 * the stream (`notification_subscribers`), which puts it on the payment
 * notifier's watch list even without a registered push device.
 */
import crypto from "crypto";
import { EventEmitter } from "events";
import type { Queryable } from "../db";

export const NOTIFICATION_KINDS = [
  "payment_received",
  "multisig_signature_requested",
  "multisig_ready",
  "multisig_submitted",
  "recovery_initiated",
  "recovery_approved",
  "guardian_added",
  "guardian_removed",
  "guardian_approval_needed",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotificationInput {
  kind: NotificationKind;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  /** Idempotency: a second notify with the same (account, dedupKey) is a no-op. */
  dedupKey?: string;
}

export interface Notification {
  id: string;
  account: string;
  kind: NotificationKind;
  title: string;
  body: string;
  data: Record<string, unknown>;
  createdAt: string;
  readAt: string | null;
}

export interface NotificationStore {
  insert(account: string, input: NotificationInput): Promise<Notification | null>;
  list(account: string, options: { limit: number; before?: string; unreadOnly?: boolean }): Promise<Notification[]>;
  unreadCount(account: string): Promise<number>;
  markRead(account: string, ids: string[] | "all"): Promise<number>;
  subscribe(account: string): Promise<void>;
}

export async function ensureNotificationTables(db: Queryable): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id          BIGSERIAL    PRIMARY KEY,
      account     VARCHAR(56)  NOT NULL,
      kind        VARCHAR(40)  NOT NULL,
      title       TEXT         NOT NULL,
      body        TEXT         NOT NULL,
      data        JSONB        NOT NULL DEFAULT '{}'::jsonb,
      dedup_key   VARCHAR(200),
      created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      read_at     TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS notifications_account_id_idx ON notifications (account, id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedup_idx
      ON notifications (account, dedup_key) WHERE dedup_key IS NOT NULL;
    CREATE TABLE IF NOT EXISTS notification_subscribers (
      account     VARCHAR(56)  PRIMARY KEY,
      created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    );
  `);
}

interface Row {
  id: string;
  account: string;
  kind: NotificationKind;
  title: string;
  body: string;
  data: Record<string, unknown>;
  created_at: Date;
  read_at: Date | null;
}

function toNotification(r: Row): Notification {
  return {
    id: String(r.id),
    account: r.account,
    kind: r.kind,
    title: r.title,
    body: r.body,
    data: r.data ?? {},
    createdAt: r.created_at.toISOString(),
    readAt: r.read_at ? r.read_at.toISOString() : null,
  };
}

export class PgNotificationStore implements NotificationStore {
  private ready: Promise<void> | null = null;

  constructor(private readonly db: Queryable) {}

  private ensure(): Promise<void> {
    if (!this.ready) {
      this.ready = ensureNotificationTables(this.db).catch((err) => {
        this.ready = null;
        throw err;
      });
    }
    return this.ready;
  }

  async insert(account: string, input: NotificationInput): Promise<Notification | null> {
    await this.ensure();
    const { rows } = await this.db.query<Row>(
      `INSERT INTO notifications (account, kind, title, body, data, dedup_key)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [account, input.kind, input.title, input.body, JSON.stringify(input.data ?? {}), input.dedupKey ?? null]
    );
    return rows[0] ? toNotification(rows[0]) : null;
  }

  async list(account: string, options: { limit: number; before?: string; unreadOnly?: boolean }) {
    await this.ensure();
    const params: unknown[] = [account, options.limit];
    let where = "account = $1";
    if (options.before) {
      params.push(options.before);
      where += ` AND id < $${params.length}`;
    }
    if (options.unreadOnly) where += " AND read_at IS NULL";
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM notifications WHERE ${where} ORDER BY id DESC LIMIT $2`,
      params as any[]
    );
    return rows.map(toNotification);
  }

  async unreadCount(account: string): Promise<number> {
    await this.ensure();
    const { rows } = await this.db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM notifications WHERE account = $1 AND read_at IS NULL`,
      [account]
    );
    return Number(rows[0]?.count ?? 0);
  }

  async markRead(account: string, ids: string[] | "all"): Promise<number> {
    await this.ensure();
    const { rowCount } =
      ids === "all"
        ? await this.db.query(`UPDATE notifications SET read_at = NOW() WHERE account = $1 AND read_at IS NULL`, [
            account,
          ])
        : await this.db.query(
            `UPDATE notifications SET read_at = NOW()
             WHERE account = $1 AND read_at IS NULL AND id = ANY($2::bigint[])`,
            [account, ids]
          );
    return rowCount ?? 0;
  }

  async subscribe(account: string): Promise<void> {
    await this.ensure();
    await this.db.query(
      `INSERT INTO notification_subscribers (account) VALUES ($1) ON CONFLICT (account) DO NOTHING`,
      [account]
    );
  }
}

/** Max simultaneous live streams per account (tabs/devices) in one process. */
export const MAX_STREAMS_PER_ACCOUNT = 5;

export class NotificationCenter {
  private readonly emitter = new EventEmitter();
  private readonly streams = new Map<string, number>();
  private readonly tickets = new Map<string, { account: string; expiresAt: number }>();

  constructor(private store: NotificationStore | null = null) {
    this.emitter.setMaxListeners(0);
  }

  /** Swap the backing store (index.ts wires Postgres; tests use memory). */
  setStore(store: NotificationStore | null): void {
    this.store = store;
  }

  getStore(): NotificationStore {
    if (!this.store) throw new Error("notification store not configured");
    return this.store;
  }

  /** Store + push live. Never throws: notifications are best effort. */
  async notify(account: string, input: NotificationInput): Promise<Notification | null> {
    if (!this.store) return null;
    try {
      const saved = await this.store.insert(account, input);
      if (saved) this.emitter.emit(account, saved);
      return saved;
    } catch (err) {
      console.error("[notifications] failed to record notification", (err as Error).message);
      return null;
    }
  }

  /** Listen for an account's new notifications. Returns the unsubscribe fn, or null at the stream cap. */
  listen(account: string, onNotification: (n: Notification) => void): (() => void) | null {
    const open = this.streams.get(account) ?? 0;
    if (open >= MAX_STREAMS_PER_ACCOUNT) return null;
    this.streams.set(account, open + 1);
    this.emitter.on(account, onNotification);
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      this.emitter.off(account, onNotification);
      const left = (this.streams.get(account) ?? 1) - 1;
      if (left <= 0) this.streams.delete(account);
      else this.streams.set(account, left);
    };
  }

  /**
   * Single-use, 60-second ticket for opening the SSE stream with EventSource
   * (which cannot send an Authorization header). Never put the JWT in a URL.
   */
  issueStreamTicket(account: string, ttlMs = 60_000): { ticket: string; expiresAt: string } {
    const now = Date.now();
    for (const [key, value] of this.tickets) if (value.expiresAt <= now) this.tickets.delete(key);
    const ticket = crypto.randomBytes(24).toString("base64url");
    const expiresAt = now + ttlMs;
    this.tickets.set(ticket, { account, expiresAt });
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  redeemStreamTicket(ticket: string): string | null {
    const entry = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!entry || entry.expiresAt <= Date.now()) return null;
    return entry.account;
  }
}

export const notificationCenter = new NotificationCenter();
