# Stellar Global Wallet

![Network](https://img.shields.io/badge/network-testnet-orange?style=for-the-badge&logo=stellar)

Stellar Global Wallet (GlobeWallet) is a multi-asset wallet on Stellar. This
monorepo contains the **backend API**, the **web frontend**, the **Soroban smart
contracts**, and the shared **TypeScript packages**.

The former `HACKMD.md` overview has been consolidated into this file; see
[Documentation](#documentation) for the pointer kept for existing links.

## Architecture

```mermaid
flowchart LR
    subgraph CLIENTS["Clients"]
        WEB["Web app<br/>Next.js (App Router)"]
        MOB["Mobile app<br/>planned"]
    end

    subgraph API["backend/"]
        EXP["Express 5 API<br/>TypeScript"]
        PG[("PostgreSQL<br/>audit log · state")]
        RD[("Redis<br/>locks · cache")]
    end

    subgraph CHAIN["Stellar testnet"]
        HZ["Horizon"]
        RPC["Soroban RPC"]
        GW["globe-wallet"]
        TW["token-wrapper"]
        SA["smart-account /<br/>passkey-account"]
    end

    WEB -->|"REST · OpenAPI · @globe-wallet/sdk"| EXP
    MOB -.->|"planned"| EXP
    EXP --- PG
    EXP --- RD
    EXP -->|"payments, balances"| HZ
    EXP -->|"get_assets, record_spend"| RPC
    RPC --> GW
    GW -->|"transfer_from"| TW
    SA --> GW

    classDef planned stroke-dasharray: 5 5,fill:#f5f5f5,color:#777
    class MOB planned
```

### Repository layout

| Path | Package | Stack | Status |
|:-:|---|---|:-:|
| `backend/` | `globe-wallet-backend` | Node.js 20+ · Express 5 · TypeScript · PostgreSQL · Redis | Testnet |
| `frontend/` | `@globe-wallet/frontend` | Next.js 16 (App Router) · React 19 · Tailwind CSS v4 · TanStack Query · Freighter SEP-10 | Testnet |
| `contract/` | Soroban contracts | Rust · Soroban SDK 21.x | Testnet |
| `packages/sdk/` | `@globe-wallet/sdk` | Typed API and contract client (Node, browsers, React Native) | Published workspace package |
| `packages/types/` | `@stellar-global-wallet/types` | Shared domain types | Workspace package |
| `packages/i18n/` | `@globe-wallet/i18n` | Typed error/notification message catalogues | Workspace package |
| `packages/fixtures/` | `@globe-wallet/fixtures` | Shared test fixtures | Workspace package |
| `packages/bindings/globe-wallet/` | Generated contract bindings | TypeScript bindings for Soroban contracts | Generated in CI |
| `docs/` | Project docs | Threat model, protocol specs, operations | — |

A React Native mobile app is planned but not built yet.

## Documentation

- [Backend design notes](backend/docs/design/README.md)
- [Contract design notes](contract/docs/design/README.md)
- [Contract architecture](contract/docs/design/architecture.md)
- [System threat model](docs/threat-model.md)

## Getting started

Install dependencies from the **repo root** (this is an npm workspaces
monorepo; the lockfile lives at the root):

```bash
git clone https://github.com/Genghis-codes/Stellar-Global-Wallet.git
cd Stellar-Global-Wallet
npm ci
npm run build:packages
```

### Backend API

```bash
cp backend/.env.example backend/.env   # testnet defaults + a live demo contract ID
npm run dev --workspace backend        # API on http://localhost:4000
npm test --workspace backend           # Jest suite
npm run type-check --workspace backend
```

The `.env.example` points at a real testnet contract with a demo user, so read
endpoints work without deploying anything. See
[`backend/README.md`](backend/README.md) for backend details.

### Web frontend

```bash
cp frontend/.env.example frontend/.env.local
npm run dev --workspace frontend       # web app on http://localhost:3000
```

Sign-in uses [Freighter](https://www.freighter.app/) through SEP-10; keys never
leave the wallet extension. See [`frontend/README.md`](frontend/README.md) and
[`frontend/ARCHITECTURE.md`](frontend/ARCHITECTURE.md).

### Docker Compose

`docker-compose.yml` runs Postgres, Redis and the backend with healthchecks and
`depends_on` conditions so dependent services wait for a healthy database and
cache. Copy `backend/.env.example` to `backend/.env`, then:

```bash
docker compose up --build
```

Opt-in profiles add a local Stellar network (`--profile local`) and the
Toxiproxy chaos proxy (`--profile chaos`); see
[`backend/docs/chaos-testing.md`](backend/docs/chaos-testing.md) and
[`backend/docs/e2e-local-testing.md`](backend/docs/e2e-local-testing.md).

### Smart contracts

```bash
cd contract
cargo test --workspace
```

Contract builds, deployment and design notes are documented in
[`contract/README.md`](contract/README.md) and
[`contract/docs/design/architecture.md`](contract/docs/design/architecture.md).

## API reference

The OpenAPI specification in [`backend/openapi.yaml`](backend/openapi.yaml) is
the source of truth for every HTTP route. The typed client is
[`@globe-wallet/sdk`](packages/sdk/README.md).

| Group | Prefix | Notes |
|---|---|---|
| Health | `/health` | Dependency-aware health report |
| Auth | `/api/v1/auth` | SEP-10 challenge/token and session refresh |
| Account | `/api/v1/account` | Balances, transactions, contacts, exports |
| Wallet | `/api/v1/wallet` | Payments, path payments, multisig, fee-bump |
| Contract | `/api/v1/contract` | Wallet asset reads and contract spend |
| Transactions | `/api/v1/transactions` | Submission status streaming |
| Assets & prices | `/api/v1/assets`, `/api/v1/price` | Curated assets, prices and FX |
| Devices & preferences | `/api/v1/me/*`, `/api/v1/pending-txs` | Push devices, email, preferences |
| Feature flags & config | `/api/v1/flags`, `/api/v1/config`, `/api/v1/network` | Runtime capability discovery |
| CSP reports | `/csp-report` | Unversioned; see [`backend/docs/security/csp.md`](backend/docs/security/csp.md) |

See [`backend/docs/environments.md`](backend/docs/environments.md) for which
URLs, contract IDs and flags apply to local, testnet and mainnet.

## Smart contracts

Two core contracts compose to move funds under wallet policy:

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant API as Backend API
    participant RPC as Soroban RPC
    participant GW as globe-wallet
    participant TW as token-wrapper

    U->>API: Submit signed contract call (XDR)
    API->>RPC: simulateTransaction
    RPC-->>API: fee + result (fails early on SpendLimitExceeded)
    API->>RPC: sendTransaction(signed XDR)
    RPC->>GW: send / record_spend
    GW->>TW: transfer_from
    TW-->>GW: transfer complete
    GW-->>RPC: event
    RPC-->>API: SUCCESS + ledger
    API-->>U: { hash, ledger, successful }
```

### Contract capabilities

- **`globe-wallet`**: per-user asset allowlist, daily spend limits with a
  rolling 24-hour window, send wiring through `token-wrapper`, guardian-based
  social recovery with a timelock, two-step admin transfer, timelocked role
  grants, pause controls (`pause_sends` and `pause`), and upgrade timelocks.
- **`token-wrapper`**: allowance-gated `transfer_from` with explicit
  `expiry_ledger` and TTL extension.
- **`smart-account` / `passkey-account` / `account-factory`**: per-user Soroban
  smart accounts with M-of-N signers, in-contract daily spend policy, guardian
  recovery, session keys, and deterministic factory deployment.

### Social recovery lifecycle

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Pending: guardian calls initiate_recovery
    Pending --> Pending: approve_recovery / revoke_recovery_approval
    Pending --> Quorum: approvals >= threshold
    Quorum --> Pending: revoke drops below threshold (timelock resets)
    Quorum --> Executed: execute_recovery after delay
    Pending --> Idle: admin calls cancel_recovery
    Quorum --> Idle: admin calls cancel_recovery
    Executed --> [*]: new admin installed
```

### Daily spend limit

| Rule | Behaviour |
|---|---|
| Window | Rolling 24 hours, enforced by `record_spend` (#177) |
| `limit = 0` | Unlimited |
| Over limit | `SpendLimitExceeded`; no tokens move |
| Scope | Enforced inside `globe-wallet` (and inside `smart-account` for smart accounts) |

## Testnet settings

| Setting | Value |
|---|---|
| Horizon | `https://horizon-testnet.stellar.org` |
| Soroban RPC | `https://soroban-testnet.stellar.org` |
| Passphrase | `Test SDF Network ; September 2015` |
| globe-wallet (demo) | `CBGLPMNSM4FWMIZ6FFBSRN7FNVCHCI2SLZNODA27LEOXFPLWNYEAEP3K` |
| token-wrapper | Not deployed on testnet |
| Audit | Not audited |

## Documentation

- [Contributing](CONTRIBUTING.md) · [Backend contributing](backend/CONTRIBUTING.md) · [Contract contributing](contract/CONTRIBUTING.md)
- [Backend design notes](backend/docs/design/README.md)
- [Contract design notes](contract/docs/design/architecture.md)
- [System threat model](docs/threat-model.md)
- [Analytics event taxonomy](docs/specs/analytics.md)
- [Error examples](backend/docs/error-examples.md) · [Rate limits](backend/docs/rate-limits.md)
- [Backend README](backend/README.md) · [Frontend README](frontend/README.md) · [Contract README](contract/README.md) · [SDK README](packages/sdk/README.md)
- [Former HACKMD overview](HACKMD.md) (redirects to this README)

## Docker Compose

`docker-compose.yml` starts Postgres, Redis, a one-shot `seed` service that
provisions the deterministic demo accounts, and the backend API. Postgres and
Redis have healthchecks; `seed` waits for both to be healthy, and `backend`
waits for `seed` to complete successfully.

```bash
cp backend/.env.example backend/.env
docker compose up --build
docker compose up seed        # re-run demo seeding after changing accounts
```

The `seed` service exits after logging the demo account matrix. Opt-in
profiles add local Stellar (`--profile local`) and Toxiproxy
(`--profile chaos`); see [`backend/docs/e2e-local-testing.md`](backend/docs/e2e-local-testing.md)
and [`backend/docs/chaos-testing.md`](backend/docs/chaos-testing.md).

## CI and nightly smoke tests

<!-- handsoff-issue-426 -->
- #426: Route tests for `routes/assets.ts`

<!-- handsoff-issue-432 -->
- #432: Route tests for `routes/price.ts`

<!-- handsoff-issue-434 -->
- #434: Route tests for `routes/transactions.ts`

<!-- handsoff-issue-436 -->
- #436: Wallet routes: split `routes/wallet.ts` by concern

### Nightly E2E on testnet

`.github/workflows/e2e-testnet-nightly.yml` runs the end-to-end suite against Stellar testnet on a nightly schedule.

- **Dedicated accounts per run.** Each run generates fresh keypairs and funds them from Friendbot, so runs never share state with previous runs or with the demo account in `.env.example`.
- **Cleanup.** After the suite finishes (success or failure), a cleanup step removes any trustlines and open offers created by the run's accounts, so testnet state does not accumulate and consecutive runs start from a clean slate.
- **Consecutive runs are independent.** If a run is interrupted before cleanup, the next run still starts clean because it uses new accounts; leftover state from an aborted run is harmless and ages out with testnet resets.

### Releases: signed artifacts and provenance

`.github/workflows/release.yml` builds the SDK packages and container images and publishes them with supply-chain metadata. `.github/workflows/pr-package-signatures.yml` verifies signatures on pull requests that touch release artifacts.

- **Sigstore signing.** Release artifacts are signed keylessly with Sigstore (Fulcio certificate + Rekor transparency log entry). No long-lived signing keys are stored in the repository.
- **SLSA provenance.** Build provenance is generated in SLSA v1 format and attached to each release artifact, recording the source commit, workflow, and builder identity.
- **Verifying a release.** Use the `cosign` and `slsa-verifier` CLIs:

  ```bash
  # Verify the Sigstore signature and certificate identity
  cosign verify-blob \
    --certificate-identity-regexp 'https://github.com/Genghis-codes/Stellar-Global-Wallet/.github/workflows/release.yml@.*' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    --bundle <artifact>.sigstore.json \
    <artifact>

  # Verify SLSA provenance against the expected source repository
  slsa-verifier verify-artifact <artifact> \
    --provenance-path <artifact>.intoto.jsonl \
    --source-uri github.com/Genghis-codes/Stellar-Global-Wallet
  ```

  For container images, use `cosign verify <image>@<digest>` with the same certificate identity and OIDC issuer flags.

### Render blueprint

`render.yaml` describes the backend deployment on Render.

- **Health checks.** The web service exposes a health check path (`/health`) that Render probes before routing traffic; deploys that fail the probe are not promoted.
- **Autoscaling.** The service is configured with autoscaling bounds (minimum and maximum instances) driven by CPU/memory utilization, so traffic spikes scale out and idle periods scale back in.
- **Preview environments.** Pull requests can spin up isolated preview environments from the blueprint, with their own service instances and environment variables, torn down when the PR closes.

### Observability: OpenTelemetry collector

`otel-collector-config.yaml` configures the OpenTelemetry collector used for traces and metrics.

- **Tail sampling.** The collector buffers spans and tail-samples: all traces containing errors are kept, while successful traces are sampled at a reduced rate to control cost.
- **PII scrubbing.** Attribute processors drop or redact PII-bearing attributes (for example user identifiers, email addresses, and request bodies) before export, so telemetry backends never receive personal data.

## Contributing

Read [`CONTRIBUTING.md`](CONTRIBUTING.md) for the frontend/mobile workflow,
[`backend/CONTRIBUTING.md`](backend/CONTRIBUTING.md) for backend changes, and
[`contract/CONTRIBUTING.md`](contract/CONTRIBUTING.md) for contract changes.
Design notes live in [`backend/docs/design/`](backend/docs/design/README.md)
and [`contract/docs/design/`](contract/docs/design/architecture.md).

## Road to mainnet

1. Client-side signing end to end (no secret keys in API request bodies).
2. Deploy `token-wrapper` and complete backend contract coverage.
3. Build the mobile app.
4. Third-party security audit of contracts and backend.
5. Mainnet deployment.
