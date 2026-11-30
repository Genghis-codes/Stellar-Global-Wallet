"use client";

import Link from "next/link";
import { useRef, useState, type ChangeEvent } from "react";
import { DownloadIcon, PenIcon, PlusIcon, SendIcon, UploadIcon, UsersIcon } from "@/components/icons";
import { PageHeader } from "@/components/layout/PageHeader";
import { AddressDisplay, Badge, Button, Card, EmptyState, Input, Modal, useToast } from "@/components/ui";
import { useContacts } from "@/hooks/useContacts";
import { ContactError, exportContacts, searchContacts, type Contact } from "@/lib/contacts";
import { ContactFormModal } from "./ContactFormModal";

/** Link into the send flow with the contact prefilled (the send page reads ?to= and ?memo=). */
export function sendHref(contact: Pick<Contact, "address" | "memo" | "memoType">): string {
  const params = new URLSearchParams({ to: contact.address });
  if (contact.memo && contact.memoType === "text") params.set("memo", contact.memo);
  return `/send?${params.toString()}`;
}

function download(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

type Editing = { mode: "new" } | { mode: "edit"; contact: Contact } | null;

/** Address book: search, add, edit, delete, import and export contacts. */
export function ContactsView() {
  const { contacts, save, remove, importFile } = useContacts();
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Editing>(null);
  const [deleting, setDeleting] = useState<Contact | null>(null);
  const [formKey, setFormKey] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);

  const shown = searchContacts(contacts, query);

  function open(next: Editing) {
    setFormKey((k) => k + 1);
    setEditing(next);
  }

  async function onImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const result = importFile(await file.text());
      toast.show({
        tone: "success",
        title: "Contacts imported",
        description: `${result.added} added, ${result.updated} updated${result.skipped ? `, ${result.skipped} skipped` : ""}.`,
      });
    } catch (err) {
      toast.show({ tone: "danger", title: "Import failed", description: err instanceof ContactError ? err.message : "Couldn't read this file." });
    }
  }

  return (
    <div>
      <PageHeader
        title="Contacts"
        description="People and services you pay often. Stored privately in this browser."
        actions={
          <>
            <input ref={fileRef} type="file" accept="application/json,.json" className="hidden" onChange={onImport} aria-label="Import contacts file" />
            <Button variant="secondary" size="sm" leftIcon={<UploadIcon className="h-4 w-4" />} onClick={() => fileRef.current?.click()}>
              Import
            </Button>
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<DownloadIcon className="h-4 w-4" />}
              disabled={contacts.length === 0}
              onClick={() => download("globewallet-contacts.json", exportContacts(contacts))}
            >
              Export
            </Button>
            <Button size="sm" leftIcon={<PlusIcon className="h-4 w-4" />} onClick={() => open({ mode: "new" })}>
              New contact
            </Button>
          </>
        }
      />

      {contacts.length === 0 ? (
        <EmptyState
          icon={<UsersIcon />}
          title="No contacts yet"
          description="Save the addresses you pay often, with their memo, so you never paste the wrong one."
          action={<Button onClick={() => open({ mode: "new" })}>Add your first contact</Button>}
        />
      ) : (
        <Card>
          <div className="border-b border-border p-4">
            <Input
              type="search"
              aria-label="Search contacts"
              placeholder="Search by name, address, memo or note"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {shown.length === 0 ? (
            <p className="p-6 text-center text-sm text-fg-muted">No contacts match “{query}”.</p>
          ) : (
            <ul className="divide-y divide-border" aria-label="Contacts">
              {shown.map((contact) => (
                <li key={contact.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-fg">{contact.name}</span>
                      {contact.memo && (
                        <Badge tone="neutral">
                          memo {contact.memoType}: {contact.memo}
                        </Badge>
                      )}
                    </div>
                    <div className="mt-1 text-fg-muted">
                      {contact.address.includes("*") ? <span className="font-mono text-sm">{contact.address}</span> : <AddressDisplay address={contact.address} chars={6} />}
                    </div>
                    {contact.note && <p className="mt-1 text-sm text-fg-muted">{contact.note}</p>}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Link
                      href={sendHref(contact)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-medium text-primary-fg hover:bg-primary-hover"
                      aria-label={`Send to ${contact.name}`}
                    >
                      <SendIcon className="h-4 w-4" />
                      Send
                    </Link>
                    <Button variant="ghost" size="sm" aria-label={`Edit ${contact.name}`} onClick={() => open({ mode: "edit", contact })}>
                      <PenIcon className="h-4 w-4" />
                    </Button>
                    <Button variant="ghost" size="sm" aria-label={`Delete ${contact.name}`} onClick={() => setDeleting(contact)}>
                      Delete
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {editing && (
        <ContactFormModal
          key={formKey}
          open
          contact={editing.mode === "edit" ? editing.contact : undefined}
          onClose={() => setEditing(null)}
          onSave={(input, id) => {
            const saved = save(input, id);
            toast.show({ tone: "success", title: id ? "Contact updated" : "Contact added", description: saved.name });
            return saved;
          }}
        />
      )}

      <Modal
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title="Delete contact?"
        description={deleting ? `${deleting.name} will be removed from this browser's address book.` : undefined}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (deleting) remove(deleting.id);
                setDeleting(null);
              }}
            >
              Delete
            </Button>
          </>
        }
      />
    </div>
  );
}
