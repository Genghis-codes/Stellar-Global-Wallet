import { describe, expect, it } from "vitest";
import {
  ContactError,
  contactsKey,
  exportContacts,
  findContact,
  importContacts,
  readContacts,
  removeContact,
  saveContact,
  searchContacts,
  sortContacts,
  validateContact,
  type ContactStorage,
} from ".";

const ME = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const ALICE = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const BOB = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";

function memoryStorage(): ContactStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe("validateContact", () => {
  it("requires a name and a payable address", () => {
    expect(validateContact({ name: "", address: "nope" })).toEqual({
      name: "Enter a name.",
      address: expect.stringContaining("Stellar address"),
    });
    expect(validateContact({ name: "Alice", address: ALICE })).toEqual({});
    expect(validateContact({ name: "Alice", address: "alice*example.com" })).toEqual({});
  });

  it("checks memos and lengths", () => {
    expect(validateContact({ name: "A", address: ALICE, memoType: "id", memo: "abc" }).memo).toMatch(/whole number/);
    expect(validateContact({ name: "x".repeat(65), address: ALICE }).name).toMatch(/64/);
    expect(validateContact({ name: "A", address: ALICE, note: "x".repeat(281) }).note).toMatch(/280/);
  });
});

describe("contact storage", () => {
  it("adds, updates and removes contacts per account", () => {
    const storage = memoryStorage();
    const alice = saveContact(ME, { name: " Alice ", address: ALICE }, undefined, storage);
    expect(alice).toMatchObject({ name: "Alice", address: ALICE, memoType: "none", memo: "" });
    expect(readContacts(ME, storage)).toHaveLength(1);
    expect(readContacts(BOB, storage)).toHaveLength(0);

    const renamed = saveContact(ME, { name: "Alice B", address: ALICE }, alice.id, storage);
    expect(renamed.id).toBe(alice.id);
    expect(readContacts(ME, storage)[0]!.name).toBe("Alice B");

    expect(removeContact(ME, alice.id, storage)).toEqual([]);
  });

  it("rejects duplicates of the same address and memo but allows another memo", () => {
    const storage = memoryStorage();
    saveContact(ME, { name: "Exchange", address: ALICE, memoType: "id", memo: "1" }, undefined, storage);
    expect(() =>
      saveContact(ME, { name: "Again", address: ALICE, memoType: "id", memo: "1" }, undefined, storage),
    ).toThrow(ContactError);
    expect(() =>
      saveContact(ME, { name: "Exchange 2", address: ALICE, memoType: "id", memo: "2" }, undefined, storage),
    ).not.toThrow();
  });

  it("lower-cases federation addresses and drops empty memos", () => {
    const c = saveContact(ME, { name: "Fed", address: "Bob*Example.com", memoType: "text", memo: "  " }, undefined, memoryStorage());
    expect(c.address).toBe("bob*example.com");
    expect(c.memoType).toBe("none");
  });

  it("ignores corrupt storage", () => {
    const storage = memoryStorage();
    storage.setItem(contactsKey(ME), "{oops");
    expect(readContacts(ME, storage)).toEqual([]);
    storage.setItem(contactsKey(ME), JSON.stringify([{ id: 1 }, null]));
    expect(readContacts(ME, storage)).toEqual([]);
  });
});

describe("search, sort and lookup", () => {
  const storage = memoryStorage();
  const bob = saveContact(ME, { name: "bob", address: BOB, note: "rent" }, undefined, storage);
  const alice = saveContact(ME, { name: "Alice", address: ALICE }, undefined, storage);
  const shop = saveContact(ME, { name: "Shop", address: ALICE, memoType: "text", memo: "order-9" }, undefined, storage);
  const all = readContacts(ME, storage);

  it("sorts by name and searches every field", () => {
    expect(sortContacts(all).map((c) => c.name)).toEqual(["Alice", "bob", "Shop"]);
    expect(searchContacts(all, "RENT")).toEqual([bob]);
    expect(searchContacts(all, "order")).toEqual([shop]);
    expect(searchContacts(all, "  ")).toHaveLength(3);
  });

  it("finds the best contact for an address and memo", () => {
    expect(findContact(all, ALICE)).toEqual(alice);
    expect(findContact(all, ALICE, "order-9")).toEqual(shop);
    expect(findContact(all, undefined)).toBeUndefined();
  });
});

describe("export and import", () => {
  it("round-trips and merges by address and memo", () => {
    const from = memoryStorage();
    saveContact(ME, { name: "Alice", address: ALICE }, undefined, from);
    saveContact(ME, { name: "Bob", address: BOB }, undefined, from);
    const file = exportContacts(readContacts(ME, from));

    const to = memoryStorage();
    saveContact(ME, { name: "Old Alice", address: ALICE }, undefined, to);
    const result = importContacts(ME, file, to);
    expect(result).toMatchObject({ added: 1, updated: 1, skipped: 0 });
    expect(sortContacts(readContacts(ME, to)).map((c) => c.name)).toEqual(["Alice", "Bob"]);
  });

  it("skips invalid entries and rejects non-exports", () => {
    const storage = memoryStorage();
    const result = importContacts(ME, JSON.stringify([{ name: "x", address: "bad" }, { name: "A", address: ALICE }]), storage);
    expect(result).toMatchObject({ added: 1, skipped: 1 });
    expect(() => importContacts(ME, "not json", storage)).toThrow(/valid JSON/);
    expect(() => importContacts(ME, JSON.stringify({ foo: 1 }), storage)).toThrow(/export/);
  });
});
