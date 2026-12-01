"use client";

import { useState } from "react";
import { AddressDisplay, Button, Card, CardBody, CardHeader, Countdown, useToast } from "@/components/ui";
import { api } from "@/lib/api";
import type { PendingGuardianChange } from "@/lib/api/endpoints/contract";
import { useCountdown } from "@/hooks/useCountdown";
import { useContractTx } from "@/hooks/useContractTx";
import { phaseLabel, useTxErrorToast } from "@/hooks/useSignAndSubmit";

export interface PendingGuardianChangeCardProps {
  change: PendingGuardianChange;
  account: string;
  isAdmin: boolean;
}

/**
 * A timelocked guardian add/remove. Anyone can apply it once the delay has
 * passed; the admin can cancel it before then (e.g. if a stolen key queued it).
 */
export function PendingGuardianChangeCard({ change, account, isAdmin }: PendingGuardianChangeCardProps) {
  const toast = useToast();
  const toastError = useTxErrorToast();
  const { execute, phase, busy } = useContractTx();
  const [action, setAction] = useState<"apply" | "cancel" | null>(null);
  // Ticks until the delay passes, so Apply enables itself.
  const remaining = useCountdown(change.readyAt);
  // Without a time estimate, let the contract decide (it enforces the ledger).
  const ready = change.readyAt === null || remaining === 0;

  async function run(kind: "apply" | "cancel") {
    setAction(kind);
    try {
      await execute(() =>
        kind === "apply" ? api.contract.buildApplyGuardianChange(account) : api.contract.buildCancelGuardianChange(account),
      );
      toast.show({ title: kind === "apply" ? "Guardian change applied" : "Guardian change cancelled", tone: "success" });
    } catch (error) {
      toastError(error, kind === "apply" ? "Couldn't apply the change" : "Couldn't cancel the change");
    } finally {
      setAction(null);
    }
  }

  return (
    <Card className="border-warning">
      <CardHeader
        title={change.add ? "Guardian addition queued" : "Guardian removal queued"}
        description="Guardian changes wait out the recovery delay, so a stolen key can't swap guardians before you notice."
      />
      <CardBody className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2 text-sm text-fg">
          {change.add ? "Add" : "Remove"} <AddressDisplay address={change.guardian} />
        </div>
        <p className="text-sm text-fg-muted">
          {change.readyAt ? (
            ready ? (
              "Ready to apply."
            ) : (
              <>
                Can be applied in <Countdown target={change.readyAt} doneLabel="a moment" />.
              </>
            )
          ) : (
            `Can be applied from ledger ${change.readyAtLedger}.`
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={!ready || busy} loading={action === "apply"} onClick={() => void run("apply")}>
            {action === "apply" ? phaseLabel(phase, "Apply change") : "Apply change"}
          </Button>
          {isAdmin && (
            <Button size="sm" variant="danger" disabled={busy} loading={action === "cancel"} onClick={() => void run("cancel")}>
              {action === "cancel" ? phaseLabel(phase, "Cancel change") : "Cancel change"}
            </Button>
          )}
        </div>
      </CardBody>
    </Card>
  );
}
