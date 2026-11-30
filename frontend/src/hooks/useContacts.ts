"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useAuth } from "@/hooks/useAuth";
import {
  contactsKey,
  findContact,
  importContacts,
  readContacts,
  removeContact,
  saveContact,
  sortContacts,
  type Contact,
  type ContactInput,
} from "@/lib/contacts";

const CHANGE_EVENT = "gw:contacts-changed";
const EMPTY = "[]";

function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

function notify() {
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function readRaw(key: string | null): string {
  if (!key) return EMPTY;
  try {
    return window.localStorage.getItem(key) ?? EMPTY;
  } catch {
    return EMPTY;
  }
}

function parse(raw: string, account: string): Contact[] {
  if (raw === EMPTY || !account) return [];
  // Reuse the validating reader on a one-key, read-only store.
  return sortContacts(readContacts(account, { getItem: () => raw, setItem: () => undefined }));
}

/**
 * The signed-in account's address book (sorted by name) with mutations.
 * Changes are picked up by every component and every tab. For the send
 * flow: `const { contacts, lookup } = useContacts();`.
 */
export function useContacts() {
  const { account } = useAuth();
  const key = account ? contactsKey(account) : null;
  const raw = useSyncExternalStore(
    subscribe,
    () => readRaw(key),
    () => EMPTY,
  );
  const contacts = useMemo(() => parse(raw, account ?? ""), [raw, account]);

  const save = useCallback(
    (input: ContactInput, id?: string) => {
      if (!account) throw new Error("Not signed in");
      const contact = saveContact(account, input, id);
      notify();
      return contact;
    },
    [account],
  );

  const remove = useCallback(
    (id: string) => {
      if (!account) return;
      removeContact(account, id);
      notify();
    },
    [account],
  );

  const importFile = useCallback(
    (json: string) => {
      if (!account) throw new Error("Not signed in");
      const result = importContacts(account, json);
      notify();
      return result;
    },
    [account],
  );

  const lookup = useCallback((address: string | undefined, memo?: string) => findContact(contacts, address, memo), [contacts]);

  return { contacts, save, remove, importFile, lookup };
}
