/**
 * /api/accounts/:account/contacts — the exact contract the web app's
 * address-book sync (frontend/src/lib/contacts) calls. Real jwtAuth and
 * requireAccountMatch; an in-memory store stands in for Postgres (the SQL is
 * covered by tests/db/contactsPrivacy.test.ts).
 */
import express from "express";
import request from "supertest";
import * as StellarSdk from "@stellar/stellar-sdk";
import { Contact, ContactsStore, createContactsRouter, contactSchema } from "../../src/routes/contacts";
import { errorHandler } from "../../src/middleware/errorHandler";
import { generateAccessToken } from "../../src/utils/jwt";

const ALICE = StellarSdk.Keypair.random().publicKey();
const BOB = StellarSdk.Keypair.random().publicKey();

class MemoryStore implements ContactsStore {
  rows = new Map<string, Contact>();
  async list(account: string) {
    return [...this.rows.entries()].filter(([k]) => k.startsWith(account)).map(([, c]) => c);
  }
  async upsert(account: string, c: Contact) {
    const key = `${account}/${c.id}`;
    const existing = this.rows.get(key);
    if (existing && existing.updatedAt > c.updatedAt) return existing;
    this.rows.set(key, c);
    return c;
  }
  async remove(account: string, id: string) {
    this.rows.delete(`${account}/${id}`);
  }
}

function build(store = new MemoryStore()) {
  const app = express();
  app.use(express.json());
  app.use("/api/accounts", createContactsRouter(store));
  app.use(errorHandler);
  return { app, store };
}

const contact: Contact = {
  id: "0b6c1f7e-6a43-4f7e-9b1f-1c3f0d2a9e11",
  name: "Ada",
  address: StellarSdk.Keypair.random().publicKey(),
  memoType: "text",
  memo: "rent",
  note: "",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
};

const bearer = (acct: string) => `Bearer ${generateAccessToken(acct)}`;

beforeAll(() => jest.spyOn(console, "error").mockImplementation(() => undefined));

describe("contacts API", () => {
  it("PUT then GET round-trips a contact in the shape the frontend expects", async () => {
    const { app } = build();
    const put = await request(app)
      .put(`/api/accounts/${ALICE}/contacts/${contact.id}`)
      .set("Authorization", bearer(ALICE))
      .send(contact)
      .expect(200);
    expect(put.body).toEqual(contact);
    const list = await request(app).get(`/api/accounts/${ALICE}/contacts`).set("Authorization", bearer(ALICE)).expect(200);
    expect(list.body).toEqual({ contacts: [contact] });
    expect(contactSchema.safeParse(list.body.contacts[0]).success).toBe(true);
  });

  it("accepts muxed and federation addresses", async () => {
    const { app } = build();
    const muxed = new StellarSdk.MuxedAccount(new StellarSdk.Account(ALICE, "0"), "7").accountId();
    for (const [id, address] of [["m1", muxed], ["f1", "ada*example.com"]]) {
      await request(app)
        .put(`/api/accounts/${ALICE}/contacts/${id}`)
        .set("Authorization", bearer(ALICE))
        .send({ ...contact, id, address })
        .expect(200);
    }
  });

  it("DELETE is idempotent and answers 204", async () => {
    const { app, store } = build();
    await store.upsert(ALICE, contact);
    for (let i = 0; i < 2; i++) {
      await request(app)
        .delete(`/api/accounts/${ALICE}/contacts/${contact.id}`)
        .set("Authorization", bearer(ALICE))
        .expect(204);
    }
    expect(await store.list(ALICE)).toEqual([]);
  });

  it("requires a token and refuses another account's address book", async () => {
    const { app } = build();
    await request(app).get(`/api/accounts/${ALICE}/contacts`).expect(401);
    await request(app).get(`/api/accounts/${ALICE}/contacts`).set("Authorization", bearer(BOB)).expect(403);
    await request(app)
      .put(`/api/accounts/${ALICE}/contacts/${contact.id}`)
      .set("Authorization", bearer(BOB))
      .send(contact)
      .expect(403);
    await request(app)
      .delete(`/api/accounts/${ALICE}/contacts/${contact.id}`)
      .set("Authorization", bearer(BOB))
      .expect(403);
  });

  it.each([
    ["a bad address", { address: "not-an-address" }],
    ["an unknown memo type", { memoType: "return" }],
    ["an unknown field", { extra: 1 }],
    ["an over-long name", { name: "x".repeat(65) }],
    ["a body id that differs from the URL", { id: "other" }],
  ])("rejects %s with 400", async (_label, patch) => {
    const { app } = build();
    const res = await request(app)
      .put(`/api/accounts/${ALICE}/contacts/${contact.id}`)
      .set("Authorization", bearer(ALICE))
      .send({ ...contact, ...patch })
      .expect(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });
});
