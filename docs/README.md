# Documentation

Project-wide documentation for Stellar Global Wallet. Each app also keeps its own docs next to its code:

| App | Docs |
| --- | --- |
| Backend (Express API) | [`backend/docs/`](../backend/docs/) — design notes index: [`backend/docs/design/README.md`](../backend/docs/design/README.md) |
| Frontend (Next.js) | [`frontend/docs/`](../frontend/docs/) — [architecture and conventions](../frontend/docs/ARCHITECTURE.md) |
| Contracts (Soroban) | [`contract/docs/`](../contract/docs/) — [guide](../contract/docs/GUIDE.md), [design notes](../contract/docs/design/README.md) |
| SDK | [`packages/sdk/README.md`](../packages/sdk/README.md) |

## Layout of this folder

| Folder | What it covers |
| --- | --- |
| [`architecture/`](architecture/) | [System overview](architecture/overview.md), [amount handling](architecture/amount-handling.md), [recovery proposal expiry](architecture/recovery-proposal-expiry.md) |
| [`security/`](security/) | [Threat model](security/threat-model.md), [federation security](security/federation-security.md), [network safety](security/network-safety.md), [global value-at-risk caps](security/global-value-at-risk-caps.md) |
| [`operations/`](operations/) | [CI, releases and deployment](operations/ci-release-and-deploy.md), [mainnet launch checklist](operations/mainnet-launch-checklist.md), [protocol upgrade checklist](operations/protocol-upgrade-checklist.md), [SLIs and SLOs](operations/slis-and-slos.md), [observability and tracing](operations/observability-tracing.md), [graceful shutdown](operations/graceful-shutdown.md), [database migrations and pooling](operations/database-migrations-and-pooling.md), [session store](operations/session-store.md), [reproducible contract builds](operations/reproducible-contract-builds.md) |
| [`specs/`](specs/) | [Analytics events](specs/analytics.md), [spend limits](specs/spend-limits.md), [supply-chain hardening](specs/supply-chain-hardening.md) |
| [`issues/`](issues/) | Notes for completed issues ([handsoff notes](issues/handsoff-notes.md)) |
