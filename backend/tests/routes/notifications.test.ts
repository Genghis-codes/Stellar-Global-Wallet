import http from "http";
import { AddressInfo } from "net";
import request from "supertest";
import { createNotificationsRouter } from "../../src/routes/notifications";
import { NotificationCenter, MAX_STREAMS_PER_ACCOUNT } from "../../src/services/notifications";
import { generateAccessToken } from "../../src/utils/jwt";
import { appWithRouter } from "../helpers/routerApp";
import { MemoryNotificationStore } from "../helpers/memoryNotificationStore";

const alice = "G".padEnd(56, "A");
const bob = "G".padEnd(56, "B");
const as = (a: string) => ({ Authorization: `Bearer ${generateAccessToken(a)}` });

function setup() {
  const store = new MemoryNotificationStore();
  const center = new NotificationCenter(store);
  const app = appWithRouter("/api/v1/me/notifications", createNotificationsRouter(center, 50));
  return { store, center, app };
}

/** Open the SSE stream and collect events until `count` arrive. */
function readEvents(app: ReturnType<typeof setup>["app"], path: string, headers: Record<string, string>, count: number) {
  return new Promise<{ status: number; events: Array<{ event: string; data: any }>; close: () => void }>(
    (resolve, reject) => {
      const server = app.listen(0, () => {
        const { port } = server.address() as AddressInfo;
        const req = http.get({ port, path, headers }, (res) => {
          const events: Array<{ event: string; data: any }> = [];
          let buf = "";
          const close = () => {
            req.destroy();
            server.close();
          };
          if (res.statusCode !== 200) {
            resolve({ status: res.statusCode ?? 0, events, close });
            res.resume();
            return;
          }
          res.on("data", (chunk) => {
            buf += chunk.toString();
            let idx;
            while ((idx = buf.indexOf("\n\n")) >= 0) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const event = /^event: (.*)$/m.exec(block)?.[1];
              const data = /^data: (.*)$/m.exec(block)?.[1];
              if (event && data) events.push({ event, data: JSON.parse(data) });
              if (events.length >= count) resolve({ status: 200, events, close });
            }
          });
        });
        req.on("error", reject);
      });
    }
  );
}

describe("/api/v1/me/notifications", () => {
  it("lists only the caller's notifications, newest first, with unread count", async () => {
    const { center, app, store } = setup();
    await center.notify(alice, { kind: "payment_received", title: "t1", body: "b1" });
    await center.notify(bob, { kind: "payment_received", title: "bob", body: "b" });
    await center.notify(alice, { kind: "multisig_ready", title: "t2", body: "b2" });

    const res = await request(app).get("/api/v1/me/notifications").set(as(alice)).expect(200);
    expect(res.body.items.map((n: any) => n.title)).toEqual(["t2", "t1"]);
    expect(res.body.unreadCount).toBe(2);
    expect(store.subscribers.has(alice)).toBe(true);
  });

  it("pages with before and filters unread", async () => {
    const { center, app } = setup();
    for (let i = 0; i < 3; i++) await center.notify(alice, { kind: "payment_received", title: `t${i}`, body: "" });
    const page = await request(app).get("/api/v1/me/notifications?limit=2").set(as(alice)).expect(200);
    expect(page.body.nextCursor).toBe("2");
    const next = await request(app).get("/api/v1/me/notifications?limit=2&before=2").set(as(alice)).expect(200);
    expect(next.body.items.map((n: any) => n.title)).toEqual(["t0"]);
  });

  it("marks notifications read by id or all, never another account's", async () => {
    const { center, app } = setup();
    const a = await center.notify(alice, { kind: "payment_received", title: "a", body: "" });
    const b = await center.notify(bob, { kind: "payment_received", title: "b", body: "" });
    const res = await request(app)
      .post("/api/v1/me/notifications/read")
      .set(as(alice))
      .send({ ids: [a!.id, b!.id] })
      .expect(200);
    expect(res.body).toEqual({ updated: 1, unreadCount: 0 });
    const bobs = await request(app).get("/api/v1/me/notifications?unread=true").set(as(bob)).expect(200);
    expect(bobs.body.items).toHaveLength(1);
    await request(app).post("/api/v1/me/notifications/read").set(as(bob)).send({ all: true }).expect(200, { updated: 1, unreadCount: 0 });
    await request(app).post("/api/v1/me/notifications/read").set(as(bob)).send({}).expect(400);
  });

  it("deduplicates by dedupKey", async () => {
    const { center, store } = setup();
    await center.notify(alice, { kind: "payment_received", title: "x", body: "", dedupKey: "op:1" });
    await center.notify(alice, { kind: "payment_received", title: "x", body: "", dedupKey: "op:1" });
    expect(store.rows).toHaveLength(1);
  });

  it("requires auth", async () => {
    const { app } = setup();
    await request(app).get("/api/v1/me/notifications").expect(401);
    await request(app).get("/api/v1/me/notifications/stream").expect(401);
  });

  it("streams new notifications over SSE with the header token", async () => {
    const { center, app } = setup();
    await center.notify(alice, { kind: "payment_received", title: "old", body: "" });
    const pending = readEvents(app, "/api/v1/me/notifications/stream", as(alice), 2);
    await new Promise((r) => setTimeout(r, 100));
    await center.notify(bob, { kind: "payment_received", title: "not mine", body: "" });
    await center.notify(alice, { kind: "multisig_signature_requested", title: "sign please", body: "" });
    const { events, close } = await pending;
    close();
    expect(events[0]).toEqual({ event: "ready", data: { unreadCount: 1 } });
    expect(events[1].event).toBe("notification");
    expect(events[1].data).toMatchObject({ title: "sign please", account: alice });
  });

  it("opens the stream with a single-use ticket", async () => {
    const { app } = setup();
    const { body } = await request(app).post("/api/v1/me/notifications/stream-ticket").set(as(alice)).expect(201);
    const first = await readEvents(app, `/api/v1/me/notifications/stream?ticket=${body.ticket}`, {}, 1);
    first.close();
    expect(first.events[0].event).toBe("ready");
    const reused = await readEvents(app, `/api/v1/me/notifications/stream?ticket=${body.ticket}`, {}, 1);
    reused.close();
    expect(reused.status).toBe(401);
  });

  it("caps open streams per account", async () => {
    const { center } = setup();
    const stops = Array.from({ length: MAX_STREAMS_PER_ACCOUNT }, () => center.listen(alice, () => undefined));
    expect(stops.every(Boolean)).toBe(true);
    expect(center.listen(alice, () => undefined)).toBeNull();
    stops[0]!();
    expect(center.listen(alice, () => undefined)).not.toBeNull();
  });
});
