"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useAuth } from "@/hooks/useAuth";
import { tokenStore } from "@/lib/api";
import { env } from "@/lib/env";
import {
  contactsKey,
  createContactsApi,
  findContact,
  importContacts,
  readContacts,
  removeContact,
  saveContact,
  sortContacts,
  syncContacts,
  type Contact,
  type ContactInput,
  type SyncResult,
} from "@/lib/contacts";

const CHANGE_EVENT = "gw:contacts-changed";

const contactsApi = createContactsApi({
  baseUrl: env.apiUrl,
  getToken: () => tokenStore.get()?.accessToken ?? null,
});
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

export type ContactsSyncStatus = "idle" | "syncing" | "synced" | "error";

/**
 * The signed-in account's address book (sorted by name) with mutations.
 * Changes are picked up by every component and every tab. For the send
 * flow: `const { contacts, lookup } = useContacts();`.
 *
 * Mutations are written to localStorage immediately and then pushed to the
 * backend address book; remote contacts are merged back into localStorage so
 * the existing subscription picks them up. `syncStatus` / `syncError` expose
 * the state of the most recent sync attempt.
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

  const [syncStatus, setSyncStatus] = useState<ContactsSyncStatus>("idle");
  const [syncError, setSyncError] = useState<Error | null>(null);
  const mounted = useRef(true);
  const syncToken = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const runSync = useCallback(
    async (target: string): Promise<SyncResult | null> => {
      const token = ++syncToken.current;
      if (mounted.current) {
        setSyncStatus("syncing");
        setSyncError(null);
      }
      try {
        const result = await syncContacts(target, contactsApi);
        if (mounted.current && token === syncToken.current) {
          setSyncStatus("synced");
          setSyncError(null);
        }
        // Remote contacts were merged into localStorage; notify subscribers.
        notify();
        return result;
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (mounted.current && token === syncToken.current) {
          setSyncStatus("error");
          setSyncError(err);
        }
        return null;
      }
    },
    [],
  );

  // Sync on mount and whenever the signed-in account changes.
  useEffect(() => {
    if (!account) return;
    // Defer to a microtask so the "syncing" state update happens outside the
    // effect body (react-hooks/set-state-in-effect).
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void runSync(account);
    });
    return () => {
      cancelled = true;
    };
  }, [account, runSync]);

  const save = useCallback(
    (input: ContactInput, id?: string) => {
      if (!account) throw new Error("Not signed in");
      const contact = saveContact(account, input, id);
      notify();
      void runSync(account);
      return contact;
    },
    [account, runSync],
  );

  const remove = useCallback(
    (id: string) => {
      if (!account) return;
      removeContact(account, id);
      notify();
      void runSync(account);
    },
    [account, runSync],
  );

  const importFile = useCallback(
    (json: string) => {
      if (!account) throw new Error("Not signed in");
      const result = importContacts(account, json);
      notify();
      void runSync(account);
      return result;
    },
    [account, runSync],
  );

  const sync = useCallback(() => {
    if (!account) return Promise.resolve(null);
    return runSync(account);
  }, [account, runSync]);

  const lookup = useCallback((address: string | undefined, memo?: string) => findContact(contacts, address, memo), [contacts]);

  return {
    contacts,
    save,
    remove,
    importFile,
    lookup,
    sync,
    // Signed out: nothing to sync, regardless of the last account's state.
    syncStatus: account ? syncStatus : ("idle" as ContactsSyncStatus),
    syncError: account ? syncError : null,
  };
}
