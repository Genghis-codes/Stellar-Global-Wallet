# Architecture overview

System architecture, API map, contract behaviour, testnet settings and roadmap. Moved here from the root README.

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

## API reference

The OpenAPI specification in [`backend/openapi.yaml`](../../backend/openapi.yaml) is
the source of truth for every HTTP route. The typed client is
[`@globe-wallet/sdk`](../../packages/sdk/README.md).

| Group | Prefix | Notes |
|---|---|---|
| Health | `/health` | Dependency-aware health report |
| Auth | `/api/v1/auth` | SEP-10 challenge/token and session refresh |
| Account | `/api/v1/account` | Balances, transactions, activity, exports |
| Contacts | `/api/accounts/:account/contacts` | Postgres address book (GET list, PUT upsert, DELETE); JWT subject must equal `:account` |
| Privacy (GDPR) | `/api/v1/me/data` | `GET` export, `DELETE` erasure (body `confirm` = own address; revokes all sessions); both audited |
| Wallet | `/api/v1/wallet` | Unsigned builds (payments, path payments, trustlines, set-options), `/preview`, signed `/submit`, multisig, fee-bump |
| Contract | `/api/v1/contract` | Wallet reads, unsigned contract-call builds, signed `/wallet/submit` |
| Transactions | `/api/v1/transactions` | Transaction detail and per-account status feed |
| Resolve | `/api/v1/resolve` | `G...`, muxed `M...` and federation (`name*domain`) addresses |
| Assets & prices | `/api/v1/assets`, `/api/v1/price` | Curated assets, prices and FX |
| Devices & preferences | `/api/v1/me/*`, `/api/v1/pending-txs` | Push devices, email, preferences |
| Feature flags & config | `/api/v1/flags`, `/api/v1/config`, `/api/v1/network` | Runtime capability discovery, fee estimates |
| Dev (testnet only) | `/api/v1/dev` | Friendbot funding; not mounted on mainnet |
| Admin | `/api/v1/admin/rotate-jwt-keys` | `API_KEY`-protected JWT key rotation |
| CSP reports | `/csp-report` | Unversioned; see [`backend/docs/security/csp.md`](../../backend/docs/security/csp.md) |

See [`backend/docs/operations/environments.md`](../../backend/docs/operations/environments.md) for which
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
| globe-wallet (demo) | `CDCBI5HN3WKD72NRBO26GTGON4KMUA6CAWN5YXSR44YQUQ2J4XL7SIMH` |
| token-wrapper | Not deployed on testnet |
| Audit | Not audited |

## Road to mainnet

1. ~~Client-side signing end to end~~ — done: the API never receives secret keys.
2. Deploy `token-wrapper` and complete backend contract coverage.
3. Build the mobile app.
4. Third-party security audit of contracts and backend.
5. Mainnet deployment.
