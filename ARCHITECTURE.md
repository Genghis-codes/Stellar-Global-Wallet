# Architecture

Stellar Global Wallet (GlobeWallet) is a multi-asset Stellar wallet: a Next.js web
app, an Express API, Soroban contracts that enforce wallet policy, and shared
TypeScript packages. It runs on testnet. The API map, contract behaviour and
recovery lifecycle are in [docs/architecture/overview.md](docs/architecture/overview.md).

## Components

| Component | Path | Stack | Role |
| --- | --- | --- | --- |
| Web app | [`frontend/`](frontend/README.md) | Next.js 16, React 19, TanStack Query, Freighter | Dashboard, send/pay/receive, swap, assets, claimable balances, contacts, security, settings (`src/app/(app)/`) |
| API | [`backend/`](backend/README.md) | Express 5, TypeScript, `pg`, `redis` | REST under `/api/v1` (spec: [`backend/openapi.yaml`](backend/openapi.yaml)); SEP-10 auth, Horizon and Soroban access, notifications, audit log |
| Contracts | [`contract/`](contract/README.md) | Rust, soroban-sdk 30 | `globe-wallet` (allowlist, daily spend limit, recovery, timelocked admin), `token-wrapper`, `smart-account`, `passkey-account`, `account-factory` |
| SDK | [`packages/sdk/`](packages/sdk/README.md) | TypeScript | Typed API and contract client used by the frontend |
| Shared packages | `packages/types`, `i18n`, `fixtures`, `bindings` | TypeScript | Domain types, message catalogues, test fixtures, generated contract bindings |

PostgreSQL holds preferences, devices, contacts, pending multisig transactions,
idempotency keys and the hash-chained audit log, under row-level security; Redis
holds sessions and refresh tokens, caches and rate limits. GDPR export/erasure is
`/api/v1/me/data`; daily retention anonymises the audit log rather than deleting it. A mobile app is planned
but not built.

## Data flow

```mermaid
flowchart LR
  U[User + Freighter] --> W[Web app]
  W -- "@globe-wallet/sdk, REST" --> A[Express API]
  A --- PG[(PostgreSQL)]
  A --- RD[(Redis)]
  A -- "balances, payments, fees" --> H[Horizon]
  A -- "simulate, send" --> R[Soroban RPC]
  R --> GW[globe-wallet]
  GW -- transfer_from --> TW[token-wrapper]
  SA[smart-account / passkey-account] --> GW
  F[account-factory] -. deploys .-> SA
```

1. The user signs in with SEP-10: the API issues a challenge, Freighter signs it,
   the API returns a JWT.
2. The API is non-custodial. It builds unsigned envelopes (payments, path
   payments, trustlines, contract calls), `/wallet/preview` explains them, the user
   signs in Freighter, and `/wallet/submit` or `/contract/wallet/submit` relays the
   signed XDR after a network check. Any request body carrying a secret seed is
   refused (`rejectSecretKeys`). Contract builds are simulated first, so a call over
   the daily limit fails with `SpendLimitExceeded` before anything is signed.
3. Results and status changes are stored in Postgres and pushed to the user via
   the transaction status feed, push or email. Background workers: payment
   notifier (Horizon payments to push/email), recovery alerts, push-receipt
   cleanup and daily GDPR retention.

## Deploy topology

- Backend: [`render.yaml`](render.yaml) Blueprint (Oregon) creates a testnet preview
  API (`globewallet-api-preview`, Node, Starter plan with autoscaling and PR
  previews, `/health`), a free Postgres 16 database and a free Redis. Secrets are
  `sync: false`; at boot `backend/src/index.ts` loads them from `SECRET_PROVIDER`
  (env, Vault or AWS Secrets Manager) before the config is parsed.
- Local: `docker compose up --build` runs Postgres, Redis, a demo `seed` job and
  the API; `--profile local` adds a local Stellar node, `--profile chaos` adds
  Toxiproxy. Run the frontend with `npm run dev --workspace frontend`.
- Frontend: no hosted deployment is configured in this repo; build with
  `npm run build --workspace frontend` and point `NEXT_PUBLIC_API_URL` at the API.
- Contracts: deployed with `contract/scripts/deploy.sh` (`deploy-local.sh` for a
  local node); testnet IDs are recorded in `contract/deployments/testnet.json`.
- Releases: `release.yml` (changesets) signs artifacts with Sigstore and SLSA
  provenance. All npm packages are `private` and `UNLICENSED` (proprietary
  LICENSE), so nothing is published to npm. See [CI, releases and deployment](docs/operations/ci-release-and-deploy.md).
