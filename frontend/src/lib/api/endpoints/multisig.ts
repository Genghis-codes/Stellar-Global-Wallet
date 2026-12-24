import type { ApiClient } from "../client";
import type { AccountId } from "../types";
import type { SubmitPending, SubmitSuccess as SubmitResult } from "./wallet";

/**
 * The multisig slice of /api/v1/wallet (backend/src/routes/wallet.ts and
 * routes/clientSigning.ts): signer thresholds, the unsigned `setOptions`
 * builder and the client-signed submit. All routes need a session for the
 * same account.
 */

export interface SignerWeight {
  key: AccountId;
  weight: number;
}

/** GET /wallet/:publicKey/thresholds */
export interface AccountThresholds {
  lowThreshold: number;
  mediumThreshold: number;
  highThreshold: number;
  signers: SignerWeight[];
}

/** POST /wallet/set-options/build body. Omitted fields stay unchanged. */
export interface SetOptionsInput {
  sourcePublicKey: AccountId;
  /** Add a signer or change its weight. */
  addSigners?: SignerWeight[];
  /** Remove signers (the master key is ignored; weight it to 0 instead). */
  removeSigners?: AccountId[];
  masterWeight?: number;
  lowThreshold?: number;
  mediumThreshold?: number;
  highThreshold?: number;
}

export interface ThresholdLevels {
  low: number;
  medium: number;
  high: number;
}

/**
 * Unsigned XDR plus the signer set and thresholds the change would leave.
 * The backend refuses lock-outs with 422 `SET_OPTIONS_LOCKOUT`; softer risks
 * come back as `warnings` for the user to confirm.
 */
export interface SetOptionsResult {
  xdr: string;
  networkPassphrase: string;
  warnings: string[];
  resultingSigners: SignerWeight[];
  resultingThresholds: ThresholdLevels;
}

// Submit outcomes are shared with the wallet slice (same POST /wallet/submit route).
export type { SubmitPending, SubmitSuccess as SubmitResult } from "./wallet";
export { isSubmitPending } from "./wallet";

export function multisigApi(client: ApiClient) {
  return {
    thresholds(publicKey: AccountId, signal?: AbortSignal) {
      return client.get<AccountThresholds>(`/api/v1/wallet/${encodeURIComponent(publicKey)}/thresholds`, { signal });
    },

    buildSetOptions(input: SetOptionsInput) {
      return client.post<SetOptionsResult>("/api/v1/wallet/set-options/build", input);
    },

    /** Submit a client-signed classic envelope; `idempotencyKey` makes retries safe. */
    submit(signedXdr: string, idempotencyKey?: string) {
      return client.post<SubmitResult | SubmitPending>("/api/v1/wallet/submit", {
        signedXdr,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
    },
  };
}

export type MultisigApi = ReturnType<typeof multisigApi>;
