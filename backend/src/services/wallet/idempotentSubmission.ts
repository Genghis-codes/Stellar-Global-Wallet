import * as StellarSdk from "@stellar/stellar-sdk";
import { withAccountContext } from "../../db";
import { AppError } from "../../errors/appError";
import {
  claimIdempotencyKey,
  commitIdempotencyResult,
  IdempotencyResult,
  releaseIdempotencyKey,
  requestFingerprint,
} from "../idempotency";

export interface IdempotentSubmissionInput {
  /** Client-supplied key. Without it (or without a secret) the operation runs unguarded. */
  idempotencyKey?: string;
  /** Secret seed of the submitting account; the idempotency scope is its public key. */
  secretKey?: string;
  /** Whole request body, bound to the key via a fingerprint (#198). */
  body: unknown;
}

/**
 * Run a submission at most once per (source account, idempotency key).
 *
 * The key is claimed before `execute` runs, so a replay returns the stored
 * result instead of submitting again. A conflicting body or an in-flight
 * request is rejected. A failure before submission releases the key so the
 * client can retry.
 */
export async function runIdempotentSubmission(
  input: IdempotentSubmissionInput,
  execute: () => Promise<IdempotencyResult>
): Promise<IdempotencyResult> {
  const { idempotencyKey, secretKey } = input;
  if (!idempotencyKey || !secretKey) {
    return execute();
  }

  const sourcePublicKey = StellarSdk.Keypair.fromSecret(secretKey).publicKey();
  // Bind the key to the request body so the same key cannot be reused for a
  // different payload (#198 — request fingerprint).
  const fingerprint = requestFingerprint(input.body);

  const claim = await withAccountContext(sourcePublicKey, (tx) =>
    claimIdempotencyKey(sourcePublicKey, idempotencyKey, fingerprint, tx)
  );
  if (claim.status === "hit") {
    return { hash: claim.result.hash, successful: claim.result.successful };
  }
  if (claim.status === "conflict") {
    throw new AppError(
      "This idempotency key was already used for a different request body. Use a new key.",
      { code: "IDEMPOTENCY_KEY_REUSED", status: 422, retryable: false }
    );
  }
  if (claim.status === "in-flight") {
    throw new AppError("This request is still being processed. Retry in a moment.", {
      code: "IDEMPOTENCY_KEY_IN_FLIGHT",
      status: 409,
      retryable: true,
    });
  }

  // claim.status === "claimed" — execute, then record the result.
  let result: IdempotencyResult;
  try {
    result = await execute();
  } catch (execErr) {
    // Release the sentinel so the client can retry with the same key.
    await withAccountContext(sourcePublicKey, (tx) =>
      releaseIdempotencyKey(sourcePublicKey, idempotencyKey, tx)
    );
    throw execErr;
  }

  await withAccountContext(sourcePublicKey, (tx) =>
    commitIdempotencyResult(
      sourcePublicKey,
      idempotencyKey,
      fingerprint,
      result.hash,
      result.successful,
      tx
    )
  );
  return { hash: result.hash, successful: result.successful };
}
