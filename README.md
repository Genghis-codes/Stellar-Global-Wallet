# Stellar Global Wallet

![Network](https://img.shields.io/badge/network-testnet-orange?style=for-the-badge&logo=stellar)

Stellar Global Wallet (GlobeWallet) is a multi-asset wallet on Stellar. This
monorepo contains the **backend API** (Express 5), the **web frontend**
(Next.js), the **Soroban smart contracts**, and the shared **TypeScript
packages**.

## Repository layout

| Path | Package | Stack | Status |
|:-:|---|---|:-:|
| `backend/` | `globe-wallet-backend` | Node.js 22 · Express 5 · TypeScript · PostgreSQL · Redis | Testnet |
| `frontend/` | `@globe-wallet/frontend` | Next.js 16 (App Router) · React 19 · Tailwind CSS v4 · TanStack Query · Freighter SEP-10 | Testnet |
| `contract/` | Soroban contracts | Rust · Soroban SDK 30 | Testnet |
| `packages/sdk/` | `@globe-wallet/sdk` | Typed API and contract client (Node, browsers, React Native) | Published workspace package |
| `packages/types/` | `@stellar-global-wallet/types` | Shared domain types | Workspace package |
| `packages/i18n/` | `@globe-wallet/i18n` | Typed error/notification message catalogues | Workspace package |
| `packages/fixtures/` | `@globe-wallet/fixtures` | Shared test fixtures | Workspace package |
| `packages/bindings/globe-wallet/` | Generated contract bindings | TypeScript bindings for Soroban contracts | Generated in CI |
| `docs/` | Project docs | Threat model, protocol specs, operations | — |

A React Native mobile app is planned but not built yet.

Each app keeps its documentation in its own `docs/` folder: [`backend/docs/`](backend/docs/),
[`frontend/docs/`](frontend/docs/), [`contract/docs/`](contract/docs/); project-wide docs live in [`docs/`](docs/README.md).

## Getting started

Install dependencies from the **repo root** (this is an npm workspaces
monorepo; the lockfile lives at the root):

```bash
git clone https://github.com/Genghis-codes/Stellar-Global-Wallet.git
cd Stellar-Global-Wallet
npm ci
npm run build:packages
```

```bash
# backend API (http://localhost:4000)
cp backend/.env.example backend/.env
npm run dev --workspace backend
npm test --workspace backend

# web frontend (http://localhost:3000)
cp frontend/.env.example frontend/.env.local
npm run dev --workspace frontend

# Soroban contracts
cd contract && cargo test --workspace

# or Postgres, Redis, demo seed and the API with Docker
docker compose up --build
```

The OpenAPI specification in [`backend/openapi.yaml`](backend/openapi.yaml) is
the source of truth for every HTTP route; the typed client is
[`packages/sdk`](packages/sdk/README.md).

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — components, data flow, deploy topology
- [Toolchain versions](.github/TOOLCHAIN.md) — Node 22, npm 10.9, stellar-cli 30.1.0
- [Documentation index](docs/README.md)
- [Architecture overview](docs/architecture/overview.md) — diagrams, API map, contract behaviour, testnet settings, road to mainnet
- [CI, releases and deployment](docs/operations/ci-release-and-deploy.md)
- Design notes: [backend](backend/docs/design/README.md) · [contract](contract/docs/design/README.md)
- [System threat model](docs/security/threat-model.md)
- App READMEs: [backend](backend/README.md) · [frontend](frontend/README.md) · [contract](contract/README.md) · [SDK](packages/sdk/README.md)
- [Former HACKMD overview](HACKMD.md) (redirects to this README)

## Contributing

Read [`CONTRIBUTING.md`](CONTRIBUTING.md) for the frontend workflow,
[`backend/CONTRIBUTING.md`](backend/CONTRIBUTING.md) for backend changes, and
[`contract/CONTRIBUTING.md`](contract/CONTRIBUTING.md) for contract changes.
