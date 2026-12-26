import type { Notification, NotificationInput, NotificationStore } from "../../src/services/notifications";

/** In-memory NotificationStore for route/service tests. */
export class MemoryNotificationStore implements NotificationStore {
  rows: Notification[] = [];
  subscribers = new Set<string>();
  private seq = 0;
  private dedup = new Set<string>();

  async insert(account: string, input: NotificationInput) {
    if (input.dedupKey) {
      const key = `${account}:${input.dedupKey}`;
      if (this.dedup.has(key)) return null;
      this.dedup.add(key);
    }
    const n: Notification = {
      id: String(++this.seq),
      account,
      kind: input.kind,
      title: input.title,
      body: input.body,
      data: input.data ?? {},
      createdAt: new Date().toISOString(),
      readAt: null,
    };
    this.rows.push(n);
    return n;
  }
  async list(account: string, o: { limit: number; before?: string; unreadOnly?: boolean }) {
    return this.rows
      .filter((r) => r.account === account)
      .filter((r) => !o.before || Number(r.id) < Number(o.before))
      .filter((r) => !o.unreadOnly || !r.readAt)
      .sort((a, b) => Number(b.id) - Number(a.id))
      .slice(0, o.limit);
  }
  async unreadCount(account: string) {
    return this.rows.filter((r) => r.account === account && !r.readAt).length;
  }
  async markRead(account: string, ids: string[] | "all") {
    let n = 0;
    for (const r of this.rows) {
      if (r.account === account && !r.readAt && (ids === "all" || ids.includes(r.id))) {
        r.readAt = new Date().toISOString();
        n++;
      }
    }
    return n;
  }
  async subscribe(account: string) {
    this.subscribers.add(account);
  }
}
