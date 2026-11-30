"use client";

import { useEffect, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertIcon, ExternalLinkIcon } from "@/components/icons";
import { AddressDisplay } from "@/components/ui/AddressDisplay";
import { Button } from "@/components/ui/Button";
import { Card, CardBody } from "@/components/ui/Card";
import { useTransactionStatus } from "@/hooks/useTransaction";
import type { TransactionStatusRecord } from "@/lib/api/endpoints/transactions";
import { queryKeys } from "@/lib/query/keys";
import { txUrl } from "@/lib/stellar/explorer";
import { cn } from "@/lib/cn";

export type TxResultStatus = "success" | "pending" | "failed";

export interface TxResultProps {
  status: TxResultStatus;
  /** Transaction hash (success / pending). */
  hash?: string;
  title?: string;
  /** What happened, e.g. "Sent 10 XLM to GABC…XYZ". */
  summary?: ReactNode;
  /** Error sentence for failures. */
  error?: string;
  /** Extra actions (fee bump, view activity ...). */
  actions?: ReactNode;
  onDone?: () => void;
  onRetry?: () => void;
  doneLabel?: string;
  /** Title when a tracked pending submission turns out successful. */
  successTitle?: string;
}

const DEFAULT_TITLES: Record<TxResultStatus, string> = {
  success: "Transaction successful",
  pending: "Waiting for the network",
  failed: "Transaction failed",
};

/** What a tracked submission means for the result screen, or null while it is still in flight. */
export function trackedOutcome(record: TransactionStatusRecord | undefined): { status: TxResultStatus; error?: string } | null {
  if (!record) return null;
  if (record.status === "success") return { status: "success" };
  if (record.status === "failed") return { status: "failed", error: record.errorMessage ?? "The network rejected the transaction." };
  if (record.status === "expired") return { status: "failed", error: "The transaction expired before it was included in a ledger. Nothing was sent." };
  return null;
}

/**
 * Final step of a signing flow: success, pending (timed out) or failure, with
 * an explorer link. A pending result with a hash follows the backend's
 * submission tracker (GET /transactions/status/:hash) and turns into success
 * or failure once the network decides.
 */
export function TxResult(props: TxResultProps) {
  return props.status === "pending" && props.hash ? <TrackedTxResult {...props} hash={props.hash} /> : <TxResultCard {...props} />;
}

function TrackedTxResult(props: TxResultProps & { hash: string }) {
  const queryClient = useQueryClient();
  const { data } = useTransactionStatus(props.hash);
  const outcome = trackedOutcome(data);
  const accountId = data?.accountId;

  useEffect(() => {
    // Balances and history changed once the transaction landed.
    if (outcome?.status === "success" && accountId) void queryClient.invalidateQueries({ queryKey: queryKeys.account.all(accountId) });
  }, [outcome?.status, accountId, queryClient]);

  if (!outcome) return <TxResultCard {...props} tracking={Boolean(data)} />;
  return (
    <TxResultCard
      {...props}
      status={outcome.status}
      title={outcome.status === "success" ? props.successTitle : undefined}
      error={outcome.error}
      // Pending-only actions (speed up with a fee bump) no longer apply.
      actions={undefined}
      onRetry={outcome.status === "failed" ? props.onRetry : undefined}
    />
  );
}

function TxResultCard({
  status,
  hash,
  title,
  summary,
  error,
  actions,
  onDone,
  onRetry,
  doneLabel = "Done",
  tracking = false,
}: TxResultProps & { tracking?: boolean }) {
  return (
    <Card>
      <CardBody className="flex flex-col items-center gap-4 py-8 text-center">
        <span
          aria-hidden="true"
          className={cn(
            "flex h-12 w-12 items-center justify-center rounded-full text-xl font-semibold",
            status === "success" && "bg-success-soft text-success",
            status === "pending" && "bg-warning-soft text-warning",
            status === "failed" && "bg-danger-soft text-danger",
          )}
        >
          {status === "success" ? "✓" : <AlertIcon className="h-6 w-6" />}
        </span>
        <div role={status === "failed" ? "alert" : "status"}>
          <h2 className="text-lg font-semibold text-fg">{title ?? DEFAULT_TITLES[status]}</h2>
          {summary && <p className="mt-1 text-sm text-fg-muted">{summary}</p>}
          {status === "pending" && (
            <p className="mt-1 text-sm text-fg-muted">
              {tracking
                ? "The network hasn't confirmed it yet. We're checking every few seconds and will update this page."
                : "The network didn't confirm in time. The transaction may still land; check the explorer before trying again."}
            </p>
          )}
          {error && <p className="mt-2 text-sm text-danger">{error}</p>}
        </div>
        {hash && (
          <div className="flex flex-col items-center gap-1 text-sm">
            <AddressDisplay address={hash} chars={8} />
            <a
              href={txUrl(hash)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-primary hover:underline"
            >
              View on explorer <ExternalLinkIcon className="h-3.5 w-3.5" />
            </a>
          </div>
        )}
        {actions}
        <div className="flex gap-2">
          {onRetry && (
            <Button variant="secondary" onClick={onRetry}>
              Try again
            </Button>
          )}
          {onDone && <Button onClick={onDone}>{doneLabel}</Button>}
        </div>
      </CardBody>
    </Card>
  );
}
