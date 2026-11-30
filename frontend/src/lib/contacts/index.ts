import { classifyRecipient, recipientError } from "@/lib/stellar/recipient";
import { validateMemo, type MemoType } from "@/lib/stellar/memo";

/**
 * Address book. Contacts are private to this browser: they are stored in
 * localStorage, scoped by the signed-in account, and never sent to the
 * backend. Export/import (JSON) moves them between browsers.
 */

export interface Contact {
  id: string;
  name: string;
  /** G..., M... or federation (name*domain) address. */
  address: string;
  memoType: MemoType;
  memo: string;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export type ContactInput = Pick<Contact, "name" | "address"> & Partial<Pick<Contact, "memoType" | "memo" | "note">>;

export interface ContactStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const MAX_CONTACTS = 500;
export const MAX_NAME_LENGTH = 64;
export const MAX_NOTE_LENGTH = 280;
const EXPORT_VERSION = 1;
const MEMO_TYPES: MemoType[] = ["none", "text", "id", "hash"];

export function contactsKey(account: string): string {
  return `gw.contacts.${account}`;
}

function defaultStorage(): ContactStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Field errors for a contact, or an empty object when it is valid. */
export function validateContact(input: ContactInput): Partial<Record<"name" | "address" | "memo" | "note", string>> {
  const errors: Partial<Record<"name" | "address" | "memo" | "note", string>> = {};
  const name = input.name.trim();
  if (!name) errors.name = "Enter a name.";
  else if (name.length > MAX_NAME_LENGTH) errors.name = `Use at most ${MAX_NAME_LENGTH} characters.`;
  const addressError = recipientError(input.address);
  if (addressError) errors.address = addressError;
  const memoError = validateMemo(input.memoType ?? "none", (input.memo ?? "").trim());
  if (memoError) errors.memo = memoError;
  if ((input.note ?? "").length > MAX_NOTE_LENGTH) errors.note = `Use at most ${MAX_NOTE_LENGTH} characters.`;
  return errors;
}

function normalise(input: ContactInput): Pick<Contact, "name" | "address" | "memoType" | "memo" | "note"> {
  const memoType = input.memoType ?? "none";
  const memo = memoType === "none" ? "" : (input.memo ?? "").trim();
  const address = input.address.trim();
  return {
    name: input.name.trim(),
    // Federation addresses are case-insensitive; G/M keys are upper-case base32.
    address: classifyRecipient(address) === "federation" ? address.toLowerCase() : address,
    memoType: memo ? memoType : "none",
    memo,
    note: (input.note ?? "").trim(),
  };
}

function isContact(value: unknown): value is Contact {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.id === "string" &&
    typeof c.name === "string" &&
    typeof c.address === "string" &&
    typeof c.memo === "string" &&
    typeof c.note === "string" &&
    MEMO_TYPES.includes(c.memoType as MemoType)
  );
}

export function readContacts(account: string, storage: ContactStorage | null = defaultStorage()): Contact[] {
  if (!storage || !account) return [];
  try {
    const parsed: unknown = JSON.parse(storage.getItem(contactsKey(account)) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isContact) : [];
  } catch {
    return [];
  }
}

function write(account: string, contacts: Contact[], storage: ContactStorage | null): Contact[] {
  storage?.setItem(contactsKey(account), JSON.stringify(contacts));
  return contacts;
}

/** Contacts sorted by name (case-insensitive, locale aware). */
export function sortContacts(contacts: Contact[]): Contact[] {
  return [...contacts].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

function sameDestination(a: Pick<Contact, "address" | "memo">, b: Pick<Contact, "address" | "memo">): boolean {
  return a.address === b.address && a.memo === b.memo;
}

export class ContactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContactError";
  }
}

/** Add a contact, or update the one with `id`. Throws ContactError on invalid input or duplicates. */
export function saveContact(
  account: string,
  input: ContactInput,
  id?: string,
  storage: ContactStorage | null = defaultStorage(),
  now: Date = new Date(),
): Contact {
  const errors = validateContact(input);
  const first = Object.values(errors)[0];
  if (first) throw new ContactError(first);
  const fields = normalise(input);
  const contacts = readContacts(account, storage);
  if (contacts.some((c) => c.id !== id && sameDestination(c, fields))) {
    throw new ContactError("A contact with this address and memo already exists.");
  }
  const timestamp = now.toISOString();
  if (id) {
    const index = contacts.findIndex((c) => c.id === id);
    if (index === -1) throw new ContactError("This contact no longer exists.");
    const updated: Contact = { ...contacts[index]!, ...fields, updatedAt: timestamp };
    contacts[index] = updated;
    write(account, contacts, storage);
    return updated;
  }
  if (contacts.length >= MAX_CONTACTS) throw new ContactError(`The address book is full (${MAX_CONTACTS} contacts).`);
  const created: Contact = { id: newId(), ...fields, createdAt: timestamp, updatedAt: timestamp };
  write(account, [...contacts, created], storage);
  return created;
}

export function removeContact(account: string, id: string, storage: ContactStorage | null = defaultStorage()): Contact[] {
  return write(
    account,
    readContacts(account, storage).filter((c) => c.id !== id),
    storage,
  );
}

/** Case-insensitive match on name, address, memo and note. */
export function searchContacts(contacts: Contact[], query: string): Contact[] {
  const q = query.trim().toLowerCase();
  if (!q) return contacts;
  return contacts.filter((c) =>
    [c.name, c.address, c.memo, c.note].some((field) => field.toLowerCase().includes(q)),
  );
}

/** The contact paying to `address` (and `memo`, when given), for labelling activity rows. */
export function findContact(contacts: Contact[], address: string | undefined, memo?: string): Contact | undefined {
  if (!address) return undefined;
  const matches = contacts.filter((c) => c.address === address);
  return matches.find((c) => memo !== undefined && c.memo === memo) ?? matches.find((c) => !c.memo) ?? matches[0];
}

export function exportContacts(contacts: Contact[]): string {
  return JSON.stringify({ version: EXPORT_VERSION, contacts }, null, 2);
}

export interface ImportResult {
  contacts: Contact[];
  added: number;
  updated: number;
  skipped: number;
}

/**
 * Merge an export file into the address book. Entries are matched by
 * address + memo: a match keeps its id and takes the imported name/note.
 * Invalid entries are skipped, not fatal.
 */
export function importContacts(
  account: string,
  json: string,
  storage: ContactStorage | null = defaultStorage(),
  now: Date = new Date(),
): ImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new ContactError("This file is not valid JSON.");
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { contacts?: unknown }).contacts)
      ? (parsed as { contacts: unknown[] }).contacts
      : null;
  if (!list) throw new ContactError("This file is not a GlobeWallet contacts export.");

  const contacts = readContacts(account, storage);
  const timestamp = now.toISOString();
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const raw of list) {
    if (!raw || typeof raw !== "object") {
      skipped++;
      continue;
    }
    const r = raw as Record<string, unknown>;
    const input: ContactInput = {
      name: typeof r.name === "string" ? r.name : "",
      address: typeof r.address === "string" ? r.address : "",
      memoType: MEMO_TYPES.includes(r.memoType as MemoType) ? (r.memoType as MemoType) : "none",
      memo: typeof r.memo === "string" ? r.memo : "",
      note: typeof r.note === "string" ? r.note : "",
    };
    if (Object.keys(validateContact(input)).length > 0) {
      skipped++;
      continue;
    }
    const fields = normalise(input);
    const existing = contacts.findIndex((c) => sameDestination(c, fields));
    if (existing >= 0) {
      contacts[existing] = { ...contacts[existing]!, ...fields, updatedAt: timestamp };
      updated++;
    } else if (contacts.length < MAX_CONTACTS) {
      contacts.push({ id: newId(), ...fields, createdAt: timestamp, updatedAt: timestamp });
      added++;
    } else {
      skipped++;
    }
  }
  write(account, contacts, storage);
  return { contacts, added, updated, skipped };
}
