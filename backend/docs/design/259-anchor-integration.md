# #259: SEP-24 / SEP-6 anchor integration for deposits and withdrawals

**Status:** proposed for anchor routes; the SEP-12 KYC passthrough service layer is implemented (#479) · **Size:** XL (stacked PRs) ·
**Touches:** new `src/services/anchors/`, new `src/routes/anchors.ts`, `src/db.ts`,
`src/config.ts`, OpenAPI, `packages/sdk`

## Context

There is no on/off-ramp today. The API can move assets on-chain but cannot
turn fiat into a Stellar asset or back. Anchors provide that through
standard SEPs:

- **SEP-1** (`stellar.toml`): discovery of an anchor's endpoints, signing key and assets.
- **SEP-10**: the wallet proves control of a Stellar account and receives an anchor JWT.
- **SEP-24**: interactive (anchor-hosted web UI) deposit and withdraw. **This is the acceptance criterion.**
- **SEP-6**: programmatic (non-interactive) deposit and withdraw. It shares discovery, auth and status tracking, so the design covers it, but it ships after SEP-24.
- **SEP-12** (KYC API): customer information submission and lookup required by most production anchors. The backend acts as a **passthrough** and never stores customer PII; designed in the SEP-12 section below and implemented as a service layer in #479.
- **SEP-38** (anchor RFQ API): indicative prices (`GET /price`) and **firm quotes** (`POST /quote`, `GET /quote/:id`) with an anchor-set expiry. Firm quotes are what let a user see the exact fiat/asset amount before starting a deposit or withdrawal. Designed in the SEP-38 section below; ships after SEP-24 (stage 8).

## Key decision: who signs the SEP-10 challenge?

The SEP-10 challenge must be signed by the user's account key (or enough of its
signers to meet the account's threshold).

| Option | Pros | Cons |
|---|---|---|
| **A. Client signs (recommended).** The backend fetches and **verifies** the challenge, returns its XDR, the client signs locally, and the backend forwards it and stores the anchor JWT. | The user's secret never reaches the server. Matches the contract admin routes, which already return unsigned XDR. Supports multisig and hardware wallets. | One extra round-trip. |
| B. Server signs with a `sourceSecretKey` in the body, like `/wallet/send` | No client crypto | Spreads secret-in-body handling to a new surface, so the server holds a credential that unlocks a third party's KYC data. |

**Recommendation: A.** Option B can be added later for parity if the product
needs it, but it should not be the default.

## Architecture

```
routes/anchors.ts          thin handlers (per #258)
services/anchors/
  allowlist.ts             configured anchors (home_domain → policy)
  toml.ts                  SEP-1 fetch + parse + cache (#257 cache, ttl 1h, stale 24h)
  sep10.ts                 challenge fetch, verification, token exchange
  sep24.ts                 /info, /transactions/deposit|withdraw/interactive, /transaction(s)
  sep6.ts                  (stage 6)
  sep12.ts                 SEP-12 customer get/put/delete, ephemeral PII passthrough (#479)
  ephemeralCustomerStore.ts encrypted, TTL-bounded in-memory PII staging (#479)
  sep38.ts                 indicative prices, firm quotes, quote expiry and single-use consumption (stage 8)
  transfers.ts             persistence + status state machine
  poller.ts                background status refresh
  httpClient.ts            outbound fetch with timeouts, size limits, no redirects off-domain
```

## API (new, under `/api/v1/anchors`, all behind `jwtAuth`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | List allowlisted anchors with their supported assets (from SEP-1 + SEP-24 `/info`) |
| POST | `/:domain/auth/challenge` | `{ account }` → `{ challengeXdr, networkPassphrase }` (verified server-side first) |
| POST | `/:domain/auth/token` | `{ account, signedChallengeXdr }` → `{ expiresAt }` (the anchor JWT is stored server-side, **never returned**) |
| POST | `/:domain/sep24/deposit` | `{ account, assetCode, amount?, lang? }` → `{ transferId, interactiveUrl, anchorTransactionId }` |
| POST | `/:domain/sep24/withdraw` | same shape |
| GET | `/transfers/:transferId` | Current status, amounts and fees, plus the withdraw payment instructions when `pending_user_transfer_start` |
| GET | `/transfers?account=G…&status=…&cursor=…` | List transfers |
| GET | `/:domain/sep12/customer?account=G…&type=…&id=…&lang=…` | SEP-12 customer status and required/provided fields from the anchor. |
| PUT | `/:domain/sep12/customer` | `{ account, ...fields }` → submit customer information. Staged encrypted in memory only for the call, then wiped. |
| DELETE | `/:domain/sep12/customer/:id` | Delete the customer's KYC data at the anchor (idempotent on anchor 404). |
| GET | `/:domain/sep38/price?sellAsset=…&buyAsset=…&sellAmount=…` | Indicative price (SEP-38 `GET /price`). Not a commitment. |
| POST | `/:domain/sep38/quote` | `{ account, sellAsset, buyAsset, sellAmount \| buyAmount, context }` → firm quote `{ quoteId, expiresAt, price, sellAmount, buyAmount, fee }`. `context` is `sep24` or `sep6`. |
| GET | `/:domain/sep38/quote/:quoteId?account=G…` | Quote as stored locally (no anchor call). Returns `expired` once past `expiresAt`. |
| POST | `/:domain/sep24/deposit` and `/withdraw` (added in stage 8) | Optional `quoteId` in the body. Validated before the anchor is called (see SEP-38). |

Notes:

- `account` is validated as a checksummed G-address. Muxed (M…) accounts are
  supported via SEP-10 `memo` / muxed handling only in a later stage.
- `amount` is a decimal string, as everywhere else in the API.
- **Withdraw completion:** when the transfer reaches
  `pending_user_transfer_start`, the client sends the on-chain payment using
  the existing `/wallet/send` (or a client-signed transaction) with the
  anchor-provided `withdraw_anchor_account` and `memo`/`memo_type`. The
  backend returns those values and does not submit the payment itself.
- Every route has an OpenAPI entry and an SDK method in the same PR.
- The SEP-12 service layer (`services/anchors/sep12.ts`) is implemented in #479. Its HTTP handlers are wired with stage 6 once the anchor route foundation (stages 2–4, allowlist, encrypted anchor tokens) is on main, so the authz matrix, OpenAPI and SDK change together with real routes.

## Threat model

| Threat | Mitigation |
|---|---|
| **Malicious or spoofed anchor** (phishing interactive URL, fake toml) | **Allowlist only.** `ANCHOR_ALLOWLIST` lists home domains, and `:domain` must match an entry exactly. The TOML is fetched only from `https://{domain}/.well-known/stellar.toml`, with no redirects to another host. `interactiveUrl` must be https and its host must match the allowlist entry's permitted hosts (the domain itself plus explicit extras). |
| **SSRF through anchor-provided URLs** (`TRANSFER_SERVER_SEP0024`, `WEB_AUTH_ENDPOINT` pointing at internal IPs) | The outbound client resolves DNS and rejects private, loopback and link-local addresses (including after redirects; redirects off the TOML's host are refused). https only, with a 5 s timeout and a 256 KB response cap. |
| **SEP-10 challenge abuse.** A malicious anchor sends a "challenge" that is really a payment or `set_options` the user is tricked into signing. | Full server-side verification per SEP-10 before returning XDR, preferably with `WebAuth.readChallengeTx` from `@stellar/stellar-sdk`: source = TOML `SIGNING_KEY`, sequence 0, all ops are `manage_data`, first op source = the user's account, `home_domain` key matches, `web_auth_domain` matches the endpoint host, timebounds are valid and short, the network passphrase matches, and the anchor's signature is present. Anything else → 502 `ANCHOR_CHALLENGE_INVALID`, and nothing is returned for the client to sign. |
| **Anchor JWT theft** | Stored encrypted at rest (AES-GCM, key from `ANCHOR_TOKEN_KEY`), keyed by `(domain, account)`, never returned to clients, never logged. Deleted on expiry. |
| **Cross-user access to transfers.** Today every caller shares the JWT `sub` `"api-key-user"`, so `sub` cannot be used as the ownership boundary. | Transfers are scoped by **Stellar account**. Reads require a valid stored anchor token for that `(domain, account)`, which proves that someone holding the account key authenticated. Revisit when real per-user identity lands. |
| **Status spoofing / tampering** (trusting client-reported status) | Status only ever comes from the anchor's `/transaction` endpoint, called by the backend with the stored token. Any `stellar_transaction_id` the anchor reports is cross-checked against Horizon before it is shown as `completed` (deposit: a payment to the account for the asset exists). |
| **Amount and fee confusion** | All amounts are stored as decimal strings exactly as the anchor sent them, and never parsed to float. Display rounding is the client's job. |
| **Interactive URL leakage.** It contains a short-lived token. | Returned once, never logged, not stored after creation. |

## Data model

```sql
CREATE TABLE IF NOT EXISTS anchor_tokens (
  home_domain   text        NOT NULL,
  account       text        NOT NULL,          -- G… address
  token_enc     bytea       NOT NULL,          -- AES-GCM ciphertext
  expires_at    timestamptz NOT NULL,
  PRIMARY KEY (home_domain, account)
);

CREATE TABLE IF NOT EXISTS anchor_transfers (
  id                     uuid        PRIMARY KEY,
  home_domain            text        NOT NULL,
  account                text        NOT NULL,
  protocol               text        NOT NULL CHECK (protocol IN ('sep24','sep6')),
  kind                   text        NOT NULL CHECK (kind IN ('deposit','withdrawal')),
  asset_code             text        NOT NULL,
  asset_issuer           text,
  anchor_transaction_id  text        NOT NULL,
  status                 text        NOT NULL,   -- SEP-24 status vocabulary verbatim
  amount_in              text,                   -- decimal strings
  amount_out             text,
  amount_fee             text,
  stellar_transaction_id text,
  withdraw_anchor_account text,
  withdraw_memo          text,
  withdraw_memo_type     text,
  message                text,                   -- anchor-provided, shown to user, length-capped
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  next_poll_at           timestamptz,
  poll_failures          int         NOT NULL DEFAULT 0,
  UNIQUE (home_domain, anchor_transaction_id)
);
CREATE INDEX IF NOT EXISTS anchor_transfers_account_idx ON anchor_transfers (account, created_at DESC);
CREATE INDEX IF NOT EXISTS anchor_transfers_poll_idx    ON anchor_transfers (next_poll_at) WHERE next_poll_at IS NOT NULL;
```

### SEP-38 quotes

**Why a firm quote needs its own rules.** A firm quote is a price the anchor
commits to until `expiresAt`. Two things can go wrong: we use it after it
expired (the user gets a price nobody honours), or we use it twice or for
another account (the user gets a price meant for someone else's transfer).
So the backend enforces expiry and single use itself, and does not rely on
the anchor to reject a stale `quote_id`.

**Flow.**

1. `GET /price` (indicative, no auth needed from the anchor; the wallet route is still behind `jwtAuth`) to show an estimate.
2. `POST /quote` with the account's stored anchor token (from stage 3). The backend calls the anchor's `POST /quote` with `Authorization: Bearer <anchor JWT>`, validates the response with zod, and stores it.
3. The client starts the SEP-24 deposit or withdraw with `quoteId`. The backend checks the quote (below), then passes `quote_id` to the anchor's `/transactions/deposit|withdraw/interactive`.

**Checks on every quote the backend accepts from the anchor:**

- `expires_at` is in the future and no more than `ANCHOR_QUOTE_MAX_TTL_SECONDS` (default 600) ahead. A longer TTL is rejected, so a malicious anchor cannot pin a price for days.
- `sell_asset` and `buy_asset` match the request exactly (same codes and issuers). A mismatch is a hard reject.
- `sell_amount` / `buy_amount` / `price` / `fee.total` are decimal strings that match the request. They are never parsed to float.
- **Deviation bound:** `price` must be within `ANCHOR_QUOTE_MAX_DEVIATION_BPS` (starting value 500, my estimate, to be tuned on testnet) of the indicative `GET /price` taken in the same request. A larger gap is rejected as `ANCHOR_QUOTE_REJECTED`. This is the main protection against a quote that is a worse price than the user was shown.

**Expiry and single use.**

- A quote is usable only while `now() < expires_at - ANCHOR_QUOTE_SAFETY_MARGIN_SECONDS` (default 5). The margin covers clock skew between us and the anchor. Past that point the backend rejects it locally with 409 `ANCHOR_QUOTE_EXPIRED` and does not call the anchor.
- Consumption is atomic: `UPDATE anchor_quotes SET consumed_at = now(), transfer_id = $2 WHERE id = $1 AND consumed_at IS NULL AND expires_at > now() + margin RETURNING …`. Zero rows → 409 `ANCHOR_QUOTE_USED` or `ANCHOR_QUOTE_EXPIRED`, depending on a second read. Two concurrent creates with the same `quoteId` cannot both succeed.
- Quotes are bound to `(home_domain, account)`. Using another account's quote id returns 404 `ANCHOR_QUOTE_NOT_FOUND`, not 403, so the response does not reveal that the id exists.
- If the anchor-side deposit or withdraw fails after consumption, the quote stays consumed. Re-quoting is cheaper than a double-spend risk, and the user retries with a new quote.

**Threat additions.**

| Threat | Mitigation |
|---|---|
| Anchor returns a quote far worse than the indicative price (price manipulation) | Deviation bound against `GET /price` in the same request; reject above the bound. |
| Anchor sets a long expiry so a price stays open | `ANCHOR_QUOTE_MAX_TTL_SECONDS` cap. |
| Quote reuse (double-spend of a locked price) or cross-account use | Atomic single-use consume; `(home_domain, account)` binding. |
| Quote id guessing | Quote ids are the anchor's values, which we treat as opaque. Access always also requires the account and a stored token, so a guessed id is not enough. |
| Client sends a quote for different assets or amounts than the transfer | Backend compares the quote's assets to the SEP-24 request's `assetCode` and the amount; mismatch → 422 `ANCHOR_QUOTE_MISMATCH`. |

**Data model.**

```sql
CREATE TABLE IF NOT EXISTS anchor_quotes (
  id              text        PRIMARY KEY,         -- anchor's quote id, opaque
  home_domain     text        NOT NULL,
  account         text        NOT NULL,            -- G… address
  context         text        NOT NULL CHECK (context IN ('sep24','sep6')),
  sell_asset      text        NOT NULL,
  buy_asset       text        NOT NULL,
  sell_amount     text        NOT NULL,            -- decimal strings
  buy_amount      text        NOT NULL,
  price           text        NOT NULL,
  fee_total       text        NOT NULL,
  expires_at      timestamptz NOT NULL,
  consumed_at     timestamptz,
  transfer_id     uuid        REFERENCES anchor_transfers (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (home_domain, id)
);
CREATE INDEX IF NOT EXISTS anchor_quotes_account_idx ON anchor_quotes (home_domain, account, expires_at);
```

**Failure modes.**

| Failure | Behaviour |
|---|---|
| Anchor has no SEP-38 (`/info` missing or no `QUOTE_SERVER` in the TOML) | 422 `ANCHOR_QUOTES_UNSUPPORTED`. Deposit and withdraw without a quote still work. |
| Anchor timeout or 5xx on `POST /quote` | 503 `ANCHOR_UNAVAILABLE`, `retryable: true`. |
| Anchor 4xx on `POST /quote` (e.g. unsupported pair, amount out of range) | 422 `ANCHOR_QUOTE_REJECTED`, with the anchor's `error` text if it is a length-capped string. |
| Quote response fails zod validation or a check above | Count it as a rejected quote, never store it, return 502 `ANCHOR_QUOTE_REJECTED`. |
| Anchor JWT expired while quoting | 401 `ANCHOR_AUTH_REQUIRED` (same as stage 3). |
| Quote expires between creating the quote and starting the transfer | 409 `ANCHOR_QUOTE_EXPIRED`. The client requests a new quote. |

**Test plan (SEP-38).**

- Unit: TTL cap, expiry margin boundary (one second either side), asset and amount mismatch, deviation bound at the limit and one unit over, zod rejection of malformed bodies, consume race (two concurrent consumes, exactly one wins).
- Integration (fake anchor): quote happy path, quote used in a SEP-24 deposit, expired quote, reused quote, cross-account quote id, anchor 4xx and 5xx on `POST /quote`.

### SEP-12 KYC passthrough (#479)

**Why passthrough.** KYC data is sensitive personal data. The wallet backend
needs it only to forward a submission to the anchor's `KYC_SERVER` and return
the anchor's required/provided fields. It must not become a second store of
identity documents, addresses or bank details, and must not leak values into
logs or audit rows.

**Flow.**

1. The caller validates `account` as a checksummed G-address, resolves the
   anchor through the allowlist, and loads the encrypted SEP-10 anchor JWT for
   `(domain, account)`. The JWT is held in memory for the request only.
2. `Sep12Client` validates the fixed `KYC_SERVER` base URL (https, public DNS
   name, default port, no credentials/query/hash) and every input field with
   zod. Customer payloads are flat records: field names match
   `^[a-z][a-z0-9_]{0,63}$`, values are strings (≤ 2048 chars), finite numbers,
   booleans or null, at most 64 fields and 64 KB serialized. `id` or `type` is
   required. Validation errors list field paths only; values are never copied
   into `details`, error messages or logs.
3. `Sep12KycService.submitCustomer` stages the validated payload in
   `EphemeralCustomerStore`: AES-256-GCM under a per-store random 32-byte key,
   with a fresh 12-byte IV, auth tag, opaque handle and `expiresAt`
   (`SEP12_EPHEMERAL_TTL_MS`, default 60 s). The plaintext buffer is zeroed
   immediately after encryption.
4. The service retrieves the payload for the outbound call and sends
   `PUT {KYC_SERVER}/customer` with `Authorization: Bearer <anchor JWT>` and
   `Content-Type: application/json` through `safeHttpsRequest`: https only,
   public DNS names only, DNS lookup guard on the socket's `lookup` hook,
   **redirects refused** (so the bearer token cannot be forwarded to another
   host), a 5 s deadline and a 256 KB streaming response cap.
5. The anchor response is parsed with zod (`id`, `status`, `fields`,
   `provided_fields`, `message`) and stripped to those known fields. Malformed
   responses become `502 SEP12_INVALID_RESPONSE` without echoing the body.
6. Audit metadata is written with the existing hash-chained `logAuditEvent`
   using `SEP12_CUSTOMER_SUBMITTED`, `SEP12_CUSTOMER_REJECTED`,
   `SEP12_CUSTOMER_SUBMISSION_FAILED`, `SEP12_CUSTOMER_DELETED` or
   `SEP12_CUSTOMER_DELETE_FAILED`. Metadata contains only sorted field
   **names**, field count, anchor status and stable error code. Actor is the
   JWT subject, subject is the Stellar account; no field values, anchor
   customer id, anchor JWT or response body are recorded.
7. `finally` calls `store.delete(token)`, which overwrites the ciphertext, IV
   and auth-tag buffers with zeros and drops the map entry. This happens on
   success, anchor rejection, malformed response, transport failure and thrown
   errors. Expired entries from abandoned submissions are purged lazily on
   every store operation.

`GET /customer` supports `id`, `type` and `lang` (at least one of `id` or
`type` is required) and follows the same transport and response validation.
`DELETE /customer/{id}` URL-encodes the id, treats anchor `404` as already
deleted, and logs an audit event on success or failure.

**Data model.** No SQL table and no Redis key. The only representation is an
in-memory `EphemeralCustomerStore` entry:

```
token (random 192-bit base64url) -> { iv, ciphertext, authTag, expiresAt }
```

The encryption key is generated per store instance and never persisted.
`destroy()` zeroes it. JavaScript strings and plain objects cannot be reliably
zeroized, so the service validates before staging, keeps object lifetimes as
short as possible, and never logs or serializes PII outside the single anchor
request body.

**Threat additions.**

| Threat | Mitigation |
|---|---|
| Backend database/logs become a KYC data lake | PII is never written to Postgres, Redis, disk, audit metadata or logs; only encrypted in-memory staging during the call, wiped in `finally`. |
| Anchor JWT leaks to another host via redirect | `safeHttpsRequest` refuses every 3xx response; the `Authorization` header is only sent to the validated `KYC_SERVER` URL. |
| SSRF through a malicious `KYC_SERVER` | Base URL requires https, public DNS name, default port, no credentials/query/hash; socket-level DNS guard blocks private, loopback, link-local and metadata addresses. |
| Oversized or malformed anchor response exhausts memory or corrupts state | 256 KB streaming cap, 5 s deadline, zod schema validation, known-fields-only parsing, fixed error codes. |
| PII echoed in errors or audit | Validation issues contain paths/messages only; anchor 4xx bodies are not echoed; audit metadata is allowlisted to field names/count/status/error code; error objects carry no request body. |
| PII lingers after an abandoned request | TTL-bounded entries, lazy purge on every operation, buffer zeroing on delete and expiry, `destroy()` zeroes the key. |
| Anchor returns `REJECTED` or `NEEDS_INFO` with sensitive message | Response is returned to the authenticated caller only and never persisted; audit records the status, not the message. |

**Failure modes.**

| Failure | Behaviour |
|---|---|
| Invalid input (bad field name/type/size, missing `id`/`type`, > 64 fields) | `400 SEP12_REQUEST_INVALID` with path-only details; no anchor call, no staged entry, failure audit. |
| Anchor JWT expired or insufficient | `401 ANCHOR_AUTH_REQUIRED`; client repeats SEP-10 auth. |
| Anchor `GET /customer` has no record | `404 SEP12_CUSTOMER_NOT_FOUND`. |
| Anchor `400/409/413/422` or `PUT` status `REJECTED` | `422 SEP12_CUSTOMER_REJECTED` (HTTP 4xx) or returned `REJECTED` customer response; staged PII still deleted; no anchor body echoed. |
| Anchor timeout, DNS/network error, `429` or `5xx` | `503 ANCHOR_UNAVAILABLE`, `retryable: true`; staged PII deleted; failure audit with code only. |
| Unsafe endpoint, SSRF-blocked address or redirect | `502 ANCHOR_ENDPOINT_INVALID`, `retryable: false`. |
| Malformed/oversized response | `502 SEP12_INVALID_RESPONSE`; staged PII deleted. |
| Local payload exceeds `SEP12_MAX_PAYLOAD_BYTES` or request byte cap | `400 SEP12_REQUEST_INVALID`; nothing sent to anchor. |
| Audit write fails after a successful anchor call | Submission result is still returned; staged PII is already deleted; a fixed message is logged without metadata. |
| `DELETE` anchor returns `404` | Treated as already deleted (idempotent success). |

**Configuration.**

```
SEP12_EPHEMERAL_TTL_MS=60000        # abandoned staging entries expire after this
SEP12_MAX_PAYLOAD_BYTES=65536       # serialized customer payload size cap
```

**Test plan (SEP-12).**

- Unit: input schema (flat fields, size/field caps, missing id/type, no PII in
  errors), GET query validation, response schema rejection, HTTP and transport
  error mapping, bearer header and no-redirect transport contract.
- Store: ciphertext contains no PII, round-trip before TTL, TTL boundary purge,
  lazy purge on stage, delete/expiry zeroes ciphertext/IV/auth-tag buffers,
  tampered ciphertext discarded, key zeroed on destroy.
- Service: staged entry exists during the anchor call and `store.size() === 0`
  after success, `REJECTED`, anchor failure and unexpected throw; audit events
  for submitted/rejected/failed/deleted contain field names/count/status/error
  code only and never PII values or the anchor token; audit write failure does
  not fail a completed submission.

### Status state machine

Status values are SEP-24's own (`incomplete`, `pending_user_transfer_start`,
`pending_anchor`, `pending_stellar`, `pending_external`, `pending_trust`,
`pending_user`, `completed`, `refunded`, `expired`, `error`, `no_market`,
`too_small`, `too_large`). The backend stores them verbatim and treats
`completed`, `refunded`, `expired`, `error`, `no_market`, `too_small` and
`too_large` as **terminal**. A terminal status is never overwritten by a
non-terminal one; if an anchor tries, log it and alert. Every status change is
written to the existing audit log, and a push or email notification hooks in
via `paymentNotifier`.

### Polling

`poller.ts` runs in-process on an interval. It picks rows with
`next_poll_at <= now()` using `FOR UPDATE SKIP LOCKED`, so several instances
are safe. Backoff: 5 s for the first minute, then 30 s, then 5 min, and
stopping at a terminal status. `poll_failures` drives exponential backoff up
to 1 h. A `GET /transfers/:id` also triggers a refresh if the row is older
than 10 s, single-flighted through the #257 cache. SEP-24 callbacks
(`on_change_callback`) are deferred because they need a public signed webhook
endpoint.

## Failure modes

| Failure | Behaviour |
|---|---|
| TOML unreachable | Serve the cached TOML within its stale window (24 h). Otherwise 503 `ANCHOR_UNAVAILABLE`, `retryable: true`. |
| TOML changes `SIGNING_KEY` | The next challenge verifies against the new key. Existing tokens stay valid until they expire. Logged. |
| Anchor JWT expired | 401 `ANCHOR_AUTH_REQUIRED`. The client repeats the challenge/token flow. Polling for that account pauses until re-auth. |
| Anchor `/transaction` 404 | Mark the transfer `error` after N consecutive 404s (an anchor can lag right after creation). |
| Anchor returns a malformed body | Validate with zod and count it as a poll failure. Never write unvalidated fields. |
| User abandons the interactive flow | The status stays `incomplete` and polling backs off to 5 min. Mark it `expired` locally after 24 h of `incomplete`, and record that the expiry was local. |
| Duplicate create (client retry) | `UNIQUE (home_domain, anchor_transaction_id)`, plus an optional `idempotencyKey` on the create routes, reusing the #258 store. |
| Deposit needs a trustline (`pending_trust`) | Surface the status with a `requiredTrustline: { code, issuer }` hint. The client adds the trustline with the existing flows. |
| Server restart mid-poll | The `SKIP LOCKED` transaction rolls back and another poll picks the row up. |

## Configuration

```
ANCHOR_ALLOWLIST=testanchor.stellar.org            # comma-separated home domains
ANCHOR_ALLOWLIST_EXTRA_HOSTS=testanchor.stellar.org:demo-wallet.stellar.org   # optional, permitted interactive URL hosts
ANCHOR_TOKEN_KEY=<32-byte base64>                  # required when the allowlist is non-empty
ANCHOR_POLL_ENABLED=true
ANCHOR_QUOTE_MAX_DEVIATION_BPS=500                # SEP-38: max gap between firm price and indicative price
ANCHOR_QUOTE_MAX_TTL_SECONDS=600                  # SEP-38: reject quotes that expire further ahead than this
ANCHOR_QUOTE_SAFETY_MARGIN_SECONDS=5              # SEP-38: stop using a quote this long before expiry
SEP12_EPHEMERAL_TTL_MS=60000                      # #479: abandoned KYC staging TTL
SEP12_MAX_PAYLOAD_BYTES=65536                     # #479: KYC payload size cap
```

`.env.example` defaults to the SDF test anchor (`testanchor.stellar.org`) on
testnet. Startup fails validation if a mainnet passphrase is used with the
test anchor.

## Test plan

- **Unit:** challenge verification with one fixture per rejection rule (wrong
  signing key, non-zero sequence, extra payment op, wrong home domain, expired
  timebounds, wrong network, missing anchor signature). Plus allowlist and host
  matching, SSRF IP rejection, state machine transitions (terminal is
  immutable), and token encryption round-trip.
- **Integration (CI, no network):** a local fake anchor (express) that serves
  `stellar.toml`, SEP-10 and SEP-24 endpoints, with scripted status
  progressions. It covers the full deposit and withdraw flows, token expiry,
  malformed responses and poller backoff.
- **Integration (optional, nightly):** the same flows against
  `testanchor.stellar.org` using the SDF
  [anchor-tests](https://github.com/stellar/stellar-anchor-tests) server or
  the test anchor directly, gated by `ANCHOR_E2E=1` so the PR CI stays
  hermetic. This meets the "anchor test server flows pass" test plan item.
- The existing route test suites are unchanged.

## Stacked PR plan

1. **Design** (this note): agreed on the issue.
2. **Foundation:** outbound HTTP client (SSRF guard), allowlist config, SEP-1 TOML fetch + cache, `GET /anchors`.
3. **SEP-10:** challenge verification, token exchange, encrypted token store, auth routes.
4. **SEP-24:** `/info`, interactive deposit and withdraw, `anchor_transfers` table, `GET /transfers*`.
5. **Status tracking:** poller, Horizon cross-check, notifications, audit log.
6. **SEP-6:** non-interactive deposit and withdraw on the same tables (`protocol = 'sep6'`), wiring the SEP-12 passthrough routes (`get/put/delete customer`) now that the service layer from #479 is in place.
7. **Docs and SDK polish:** integrator guide in `docs/anchors.md`, SDK helpers.
8. **SEP-38 firm quotes:** `sep38.ts`, `anchor_quotes` table, `GET /price`, `POST /quote`, `GET /quote/:id`, and the optional `quoteId` check on SEP-24 create. Depends on stage 3 (anchor token) and stage 4 (SEP-24 create route). Ships after stage 7, so it can land after SEP-6 or in parallel with it.

Each PR updates the OpenAPI spec and `packages/sdk` for the routes it adds.

## Out of scope / deferred

- Multi-hop cross-asset conversion (SEP-38 path quotes). Single firm quotes for one asset pair are in scope (stage 8).
- SEP-24 `on_change_callback` webhooks.
- Muxed-account (M…) and memo-based shared-account SEP-10.
- Any UI. The interactive flow runs in the anchor's own web page, and the wallet UI is built separately from the design.
