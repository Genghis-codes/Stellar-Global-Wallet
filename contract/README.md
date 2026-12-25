# GlobeWallet — Contracts

Soroban smart contracts for the GlobeWallet protocol on Stellar.

| Contract | Description |
|---|---|
| `globe-wallet` | Core wallet registry — asset allowlist, spend limits, guardian recovery, admin governance |
| `token-wrapper` | Allowance-gated token transfers for protocol integrations |
| `smart-account`, `passkey-account`, `account-factory` | Per-user smart accounts with M-of-N signers and session keys |

## Layout

| Path | Contents |
|---|---|
| `contracts/` | Contract crates |
| `scripts/` | Build and deploy scripts (e.g. `deploy-local.sh`) |
| `deployments/` | Recorded deployments |
| `vendor/` | Vendored dependencies |
| `docs/` | Contract documentation |

## Quick start

```bash
cargo install --locked stellar-cli --version 30.1.0
stellar contract build
cargo test --workspace
```

## Documentation

- [Contract guide](docs/GUIDE.md) — build profiles, deployment, local network, contract APIs, spend-limit logic, events
- [Design notes](docs/design/README.md) — indexed with implementation status
- [Error codes](docs/errors.md) · [Events](docs/events.md) · [record_spend reentrancy](docs/record-spend-reentrancy.md)
- [Contributing](CONTRIBUTING.md)
