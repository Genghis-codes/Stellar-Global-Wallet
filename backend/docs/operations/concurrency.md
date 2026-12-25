# Concurrency: submissions for the same source account

> **Status (December 2026):** the API is non-custodial. It never holds a
> user's secret key, never picks a sequence number for them and has no
> per-account submission lock. The `AccountLock` (in-process and Redis) and
> the channel account pool that used to live in `src/services/locks/` were
> removed because nothing called them.

## How submissions work now

1. The client asks for an unsigned transaction (`/wallet/send/build`, the
   contract `.../build` routes). The backend loads the source account from
   Horizon or Soroban RPC and builds the envelope with the account's next
   sequence number.
2. The client signs locally and posts the envelope to `/wallet/submit` (or
   `/contract/wallet/submit`). `/wallet/submit` only relays envelopes this API
   built (`BuiltTransactionRegistry`, issue #194).
3. The backend relays the envelope exactly as signed and reports the outcome.

Because the signer owns the sequence number, two envelopes built from the
same starting sequence can't both land. Stellar accepts the first and rejects
the second with `tx_bad_seq`. That is the network's own concurrency control,
and the backend doesn't add a lock on top of it.

## Errors the caller sees

A sequence conflict is translated into `SequenceConflictError`
(`src/services/stellarErrorMapping.ts`):

```
409 Conflict
{ "error": "...funds were NOT moved...rebuild and sign again...", "code": "SEQUENCE_CONFLICT", "retryable": true }
```

It is retryable: rebuild (which picks up the new sequence number), sign and
submit again. Nothing moved for the rejected envelope.

`LOCK_TIMEOUT` and `LOCK_UNAVAILABLE` remain in the public error catalogue
for compatibility, but the backend no longer raises them.

## Multi-instance deployments

Running several API instances behind a load balancer needs no lock
configuration. Shared state lives in Postgres (built-transaction registry,
idempotency keys, audit log) and Redis (sessions, refresh tokens, the Soroban
read cache and its read-your-writes markers). `LOCK_BACKEND=redis` now only
makes `/api/v1/health/details` treat Redis as a hard dependency.

Set `TRUST_PROXY_HOPS` to the real number of proxies in front of the service
so per-IP rate limits key on the client address (see `src/config.ts`).

## Read-your-writes on the Soroban read cache

Contract reads are cached for 15 seconds (`src/services/sorobanCache.ts`).
While a user's submit is in flight their reads bypass the cache. Once a
submit succeeds, the cached reads of every contract it invoked are dropped,
so a read made right after a write sees the new state.

## Historical note (issue #3)

The original `sendPayment` signed server-side and read the sequence number
on every call without coordination, so two concurrent sends from one
account could collide and the loser surfaced as a bare Horizon 504. A
per-account lock (issue #3, then #197) and a channel account pool (#292)
were added for that custodial path. When the custodial path was removed,
both stopped having callers and were deleted.
