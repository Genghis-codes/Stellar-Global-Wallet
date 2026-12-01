"use client";

import { useState, type FormEvent } from "react";
import { Button, Input, Modal, useToast } from "@/components/ui";
import { api } from "@/lib/api";
import type { RecoveryState } from "@/lib/api/endpoints/contract";
import { MAX_RECOVERY_DELAY_HOURS, parseRecoveryConfig } from "@/lib/contract/recovery";
import { SECONDS_PER_LEDGER, formatDuration, ledgersToMs } from "@/lib/countdown";
import { useContractTx } from "@/hooks/useContractTx";
import { phaseLabel, useTxErrorToast } from "@/hooks/useSignAndSubmit";

export interface RecoveryConfigModalProps {
  open: boolean;
  onClose: () => void;
  state: RecoveryState;
  /** The contract admin (the signed-in account). */
  admin: string;
}

function hours(ledgers: number): string {
  return String(Math.round(((ledgers * SECONDS_PER_LEDGER) / 3600) * 100) / 100);
}

/** Set how many guardians must approve a recovery and how long it then waits (admin only). */
export function RecoveryConfigModal({ open, onClose, state, admin }: RecoveryConfigModalProps) {
  const toast = useToast();
  const toastError = useTxErrorToast();
  const { execute, phase, busy } = useContractTx();
  const [threshold, setThreshold] = useState(String(state.config?.threshold ?? Math.min(2, Math.max(1, state.guardianCount))));
  const [delay, setDelay] = useState(state.config ? hours(state.config.delayInLedgers) : "24");
  const [touched, setTouched] = useState(false);
  const parsed = parseRecoveryConfig(threshold, delay, state.guardianCount);
  const error = "error" in parsed ? parsed : null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if ("error" in parsed) return;
    try {
      await execute(() => api.contract.buildSetRecoveryConfig(admin, parsed.threshold, parsed.delayInLedgers));
      toast.show({ title: "Recovery settings saved", tone: "success" });
      onClose();
    } catch (err) {
      toastError(err, "Couldn't save the recovery settings");
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      dismissible={!busy}
      title="Recovery settings"
      description="Guardians need this many approvals, then the wallet waits before the new key takes over, so you can cancel a recovery you didn't ask for."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form="recovery-config-form" loading={busy}>
            {busy ? phaseLabel(phase, "Save") : "Save"}
          </Button>
        </>
      }
    >
      <form id="recovery-config-form" onSubmit={submit} noValidate className="flex flex-col gap-4">
        <Input
          label="Approvals required"
          inputMode="numeric"
          value={threshold}
          onChange={(e) => setThreshold(e.target.value)}
          hint={`Out of ${state.guardianCount} guardian${state.guardianCount === 1 ? "" : "s"}.`}
          error={touched && error?.field === "threshold" ? error.error : undefined}
        />
        <Input
          label="Delay (hours)"
          inputMode="decimal"
          value={delay}
          onChange={(e) => setDelay(e.target.value)}
          hint={
            "error" in parsed
              ? `0 to ${MAX_RECOVERY_DELAY_HOURS} hours.`
              : `About ${formatDuration(ledgersToMs(parsed.delayInLedgers))} (${parsed.delayInLedgers} ledgers).`
          }
          error={touched && error?.field === "delay" ? error.error : undefined}
        />
      </form>
    </Modal>
  );
}
