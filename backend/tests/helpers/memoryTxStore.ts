import type { TransactionRecord, TransactionStore } from "../../src/services/transactionStatus";

/** In-memory TransactionStore for route/service tests. */
export class MemoryTxStore implements TransactionStore {
  rows = new Map<string, TransactionRecord>();
  async create(record: Omit<TransactionRecord, "createdAt" | "updatedAt">) {
    const now = new Date().toISOString();
    const saved = { ...record, createdAt: now, updatedAt: now } as TransactionRecord;
    this.rows.set(record.hash, saved);
    return saved;
  }
  async get(hash: string) {
    return this.rows.get(hash) ?? null;
  }
  async update(hash: string, patch: Partial<TransactionRecord>) {
    const updated = { ...this.rows.get(hash)!, ...patch, updatedAt: new Date().toISOString() };
    this.rows.set(hash, updated);
    return updated;
  }
  async listForAccount(accountId: string, limit = 20) {
    return [...this.rows.values()].filter((r) => r.accountId === accountId).slice(0, limit);
  }
}
