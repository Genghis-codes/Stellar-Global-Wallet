/**
 * Email change / removal against a real Postgres. Runs when SGW_TEST_PG_URL
 * points at a scratch database; skipped otherwise.
 */
import { Pool } from "pg";

const sent: Array<{ to: string; text: string }> = [];
jest.mock("../../src/services/emailNotifier", () => ({
  getEmailProvider: () => ({ send: async (m: { to: string; text: string }) => void sent.push(m) }),
}));

import {
  ensureVerifiedEmailsTable,
  getEmailStatus,
  removeEmail,
  requestEmailChange,
  sendVerificationEmail,
  verifyToken,
} from "../../src/services/emailVerification";

const url = process.env.SGW_TEST_PG_URL;
const maybe = url ? describe : describe.skip;

maybe("email change and removal (Postgres)", () => {
  let db: Pool;
  const account = "G".padEnd(56, "E");
  const tokenOf = (i: number) => /token=([0-9a-f]{64})/.exec(sent[i].text)![1];

  beforeAll(async () => {
    db = new Pool({ connectionString: url });
    await db.query("DROP TABLE IF EXISTS verified_emails");
    await ensureVerifiedEmailsTable(db);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterAll(async () => {
    await db.query("DROP TABLE IF EXISTS verified_emails");
    await db.end();
  });

  it("keeps the verified address until the new one is confirmed", async () => {
    await sendVerificationEmail(account, "old@example.com", "en", db);
    await verifyToken(tokenOf(0), db);
    expect(await getEmailStatus(account, db)).toEqual({ email: "old@example.com", verified: true, pendingEmail: null });

    await requestEmailChange(account, "New@Example.com", "en", db);
    expect(sent[1].to).toBe("new@example.com");
    expect(await getEmailStatus(account, db)).toEqual({
      email: "old@example.com",
      verified: true,
      pendingEmail: "new@example.com",
    });

    const { email } = await verifyToken(tokenOf(1), db);
    expect(email).toBe("new@example.com");
    expect(await getEmailStatus(account, db)).toEqual({ email: "new@example.com", verified: true, pendingEmail: null });
  });

  it("refuses to 'change' to the address already verified", async () => {
    await expect(requestEmailChange(account, "new@example.com", "en", db)).rejects.toMatchObject({
      code: "EMAIL_ALREADY_VERIFIED",
    });
  });

  it("removes the email", async () => {
    expect(await removeEmail(account, db)).toBe(true);
    expect(await removeEmail(account, db)).toBe(false);
    expect(await getEmailStatus(account, db)).toEqual({ email: null, verified: false, pendingEmail: null });
  });
});
