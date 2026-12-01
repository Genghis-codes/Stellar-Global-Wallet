"use client";

import { useState, type FormEvent } from "react";
import { Button, Card, CardBody, CardHeader, Countdown, Input, useToast } from "@/components/ui";
import { api } from "@/lib/api";
import type { PendingUpgrade } from "@/lib/api/endpoints/config";
import { SECONDS_PER_LEDGER, formatDuration, ledgersToMs } from "@/lib/countdown";
import { useContractTx } from "@/hooks/useContractTx";
import { useCountdown } from "@/hooks/useCountdown";
import { phaseLabel, useTxErrorToast } from "@/hooks/useSignAndSubmit";

/** Shortest upgrade delay the form allows: users need time to notice and react. */
export const MIN_UPGRADE_DELAY_HOURS = 24;

export function isWasmHash(value: string): boolean {
  return /^[0-9a-f]{64}$/i.test(value.trim());
}

export interface ContractUpgradeCardProps {
  account: string;
  pending: PendingUpgrade | null | undefined;
}

/**
 * Propose and execute contract upgrades. Shown to the contract admin; the
 * contract itself checks the Upgrader role and answers 403 otherwise.
 */
export function ContractUpgradeCard({ account, pending }: ContractUpgradeCardProps) {
  const toast = useToast();
  const toastError = useTxErrorToast();
  const { execute, phase, busy } = useContractTx();
  const [hash, setHash] = useState("");
  const [hours, setHours] = useState(String(MIN_UPGRADE_DELAY_HOURS * 2));
  const [touched, setTouched] = useState(false);
  const remaining = useCountdown(pending?.executableAt);
  const executable = Boolean(pending) && (pending?.executableAt == null || remaining === 0);

  const hashError = !isWasmHash(hash) ? "Enter the 64-character hex hash of the uploaded WASM." : null;
  const hoursNumber = Number(hours);
  const delayError =
    !hours.trim() || !Number.isFinite(hoursNumber) || hoursNumber < MIN_UPGRADE_DELAY_HOURS
      ? `Use a delay of at least ${MIN_UPGRADE_DELAY_HOURS} hours.`
      : null;
  const delayInLedgers = delayError ? 0 : Math.round((hoursNumber * 3600) / SECONDS_PER_LEDGER);

  async function propose(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (hashError || delayError) return;
    try {
      await execute(() => api.contract.buildProposeUpgrade(account, hash.trim().toLowerCase(), delayInLedgers));
      toast.show({ title: "Upgrade proposed", description: `It can run in about ${formatDuration(ledgersToMs(delayInLedgers))}.`, tone: "info" });
      setHash("");
      setTouched(false);
    } catch (error) {
      toastError(error, "Couldn't propose the upgrade");
    }
  }

  async function run() {
    if (!pending) return;
    try {
      await execute(() => api.contract.buildExecuteUpgrade(account, pending.wasmHash));
      toast.show({ title: "Contract upgraded", tone: "success" });
    } catch (error) {
      toastError(error, "Couldn't execute the upgrade");
    }
  }

  return (
    <Card>
      <CardHeader title="Contract upgrade" description="Requires the contract's Upgrader role. Upgrades are timelocked so users can review them first." />
      <CardBody className="flex flex-col gap-4">
        {pending ? (
          <div className="flex flex-col gap-2 text-sm">
            <p className="text-fg">
              Queued WASM <code className="break-all font-mono text-xs">{pending.wasmHash}</code>
            </p>
            <p className="text-fg-muted">
              {pending.executableAt && !executable ? (
                <>
                  Can run in <Countdown target={pending.executableAt} doneLabel="a moment" />.
                </>
              ) : (
                `Ready to run (from ledger ${pending.readyAtLedger}).`
              )}
            </p>
            <div>
              <Button size="sm" onClick={() => void run()} disabled={!executable || busy} loading={busy}>
                {busy ? phaseLabel(phase, "Execute upgrade") : "Execute upgrade"}
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={propose} noValidate className="flex flex-col gap-3">
            <Input
              label="WASM hash"
              value={hash}
              onChange={(e) => setHash(e.target.value)}
              spellCheck={false}
              autoComplete="off"
              className="font-mono"
              error={touched && hashError ? hashError : undefined}
            />
            <Input
              label="Delay (hours)"
              inputMode="decimal"
              value={hours}
              onChange={(e) => setHours(e.target.value)}
              hint={delayError ? undefined : `About ${formatDuration(ledgersToMs(delayInLedgers))} (${delayInLedgers} ledgers).`}
              error={touched && delayError ? delayError : undefined}
            />
            <div>
              <Button type="submit" variant="secondary" size="sm" loading={busy}>
                {busy ? phaseLabel(phase, "Propose upgrade") : "Propose upgrade"}
              </Button>
            </div>
          </form>
        )}
      </CardBody>
    </Card>
  );
}
