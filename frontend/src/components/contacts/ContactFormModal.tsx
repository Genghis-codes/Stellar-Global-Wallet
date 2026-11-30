"use client";

import { useState, type FormEvent } from "react";
import { Button, Input, Modal, Select } from "@/components/ui";
import { ContactError, validateContact, type Contact, type ContactInput } from "@/lib/contacts";
import type { MemoType } from "@/lib/stellar/memo";

export interface ContactFormModalProps {
  open: boolean;
  onClose: () => void;
  /** Contact being edited; omit to add a new one. */
  contact?: Contact;
  /** Prefill for a new contact (e.g. "Save to contacts" from an activity row). */
  initial?: Partial<ContactInput>;
  onSave: (input: ContactInput, id?: string) => Contact;
}

const MEMO_OPTIONS: Array<{ value: MemoType; label: string }> = [
  { value: "none", label: "No memo" },
  { value: "text", label: "Text" },
  { value: "id", label: "ID" },
  { value: "hash", label: "Hash" },
];

type Field = "name" | "address" | "memo" | "note";

/** Add or edit an address-book entry. Mount it with a `key` so each opening starts fresh. */
export function ContactFormModal({ open, onClose, contact, initial, onSave }: ContactFormModalProps) {
  const [name, setName] = useState(contact?.name ?? initial?.name ?? "");
  const [address, setAddress] = useState(contact?.address ?? initial?.address ?? "");
  const [memoType, setMemoType] = useState<MemoType>(contact?.memoType ?? initial?.memoType ?? "none");
  const [memo, setMemo] = useState(contact?.memo ?? initial?.memo ?? "");
  const [note, setNote] = useState(contact?.note ?? initial?.note ?? "");
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    const input: ContactInput = { name, address, memoType, memo, note };
    const fieldErrors = validateContact(input);
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length > 0) return;
    try {
      onSave(input, contact?.id);
      onClose();
    } catch (err) {
      setFormError(err instanceof ContactError ? err.message : "Couldn't save this contact.");
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={contact ? "Edit contact" : "New contact"}
      description="Contacts are stored only in this browser."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="contact-form">
            Save
          </Button>
        </>
      }
    >
      <form id="contact-form" onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <Input label="Name" value={name} onChange={(e) => setName(e.target.value)} error={errors.name} autoFocus maxLength={64} />
        <Input
          label="Address"
          hint="G..., M... or a federation address (name*domain.com)"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          error={errors.address}
          spellCheck={false}
          autoComplete="off"
          className="font-mono"
        />
        <div className="grid gap-4 sm:grid-cols-[10rem_1fr]">
          <Select
            label="Memo type"
            value={memoType}
            options={MEMO_OPTIONS}
            onChange={(e) => setMemoType(e.target.value as MemoType)}
          />
          <Input
            label="Memo"
            hint="Exchanges often require one"
            value={memo}
            disabled={memoType === "none"}
            onChange={(e) => setMemo(e.target.value)}
            error={errors.memo}
          />
        </div>
        <Input label="Note" value={note} onChange={(e) => setNote(e.target.value)} error={errors.note} maxLength={280} />
        {formError && (
          <p role="alert" className="text-sm text-danger">
            {formError}
          </p>
        )}
      </form>
    </Modal>
  );
}
