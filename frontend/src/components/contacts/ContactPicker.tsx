"use client";

import Link from "next/link";
import { useState } from "react";
import { UsersIcon } from "@/components/icons";
import { Button, Input, Modal } from "@/components/ui";
import { useContacts } from "@/hooks/useContacts";
import { searchContacts, type Contact } from "@/lib/contacts";
import { truncateAddress } from "@/lib/format";

export interface ContactPickerButtonProps {
  onPick: (contact: Contact) => void;
}

/** "Contacts" button that opens a searchable list of saved contacts. Hidden when the address book is empty. */
export function ContactPickerButton({ onPick }: ContactPickerButtonProps) {
  const { contacts } = useContacts();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  if (contacts.length === 0) return null;
  const shown = searchContacts(contacts, query);

  return (
    <>
      <Button type="button" variant="ghost" size="sm" leftIcon={<UsersIcon className="h-4 w-4" />} onClick={() => setOpen(true)}>
        Contacts
      </Button>
      <Modal
        open={open}
        onClose={() => {
          setOpen(false);
          setQuery("");
        }}
        title="Choose a contact"
        footer={
          <Link href="/contacts" className="mr-auto text-sm text-primary hover:underline">
            Manage contacts
          </Link>
        }
      >
        <div className="flex flex-col gap-3">
          <Input type="search" aria-label="Search contacts" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
          {shown.length === 0 ? (
            <p className="py-4 text-center text-sm text-fg-muted">No contacts match.</p>
          ) : (
            <ul className="max-h-72 divide-y divide-border overflow-y-auto" aria-label="Saved contacts">
              {shown.map((contact) => (
                <li key={contact.id}>
                  <button
                    type="button"
                    className="flex w-full flex-col items-start rounded-lg px-2 py-2 text-left hover:bg-surface-muted"
                    onClick={() => {
                      onPick(contact);
                      setOpen(false);
                      setQuery("");
                    }}
                  >
                    <span className="text-sm font-medium text-fg">{contact.name}</span>
                    <span className="font-mono text-xs text-fg-muted">
                      {contact.address.includes("*") ? contact.address : truncateAddress(contact.address, 6, 6)}
                      {contact.memo && ` · memo ${contact.memo}`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Modal>
    </>
  );
}
