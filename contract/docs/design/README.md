# Contract design notes

Design notes, architecture references and decision records for the Soroban
contracts in [`contract/contracts/`](../../contracts/). Link the note from the
PR that implements it, and update the status in both the note and this index
when the implementation changes.

| Issue | Note | Status |
|---|---|---|
| #92 | [Threat model: wiring `record_spend` to `token-wrapper::transfer_from`](./wiring-reentrancy-threat-model.md) | Implemented |
| #177 | [`record_spend` rolling 24 h window](./record_spend_boundary.md) | Implemented |
| #180, #182 | [Per-user smart wallets and session keys](./smart-accounts.md) | Implemented (`smart-account`, `passkey-account`, `account-factory`) |
| #183 | [Vendored `ed25519-dalek` 2.2.0](./vendored-ed25519.md) | Decision record (still vendored) |
| #184 | [globe-wallet storage layout v2](./storage-layout.md) | Implemented |
| #241 | [Guardian consent: two-step invitation flow](./guardian-consent-two-step.md) | Proposed |
| #242 | [Guardian liveness checks and stale guardian replacement](./guardian-liveness-checks.md) | Proposed |
| #244 | [token-wrapper: allowance expiry vs storage TTL](./allowance-expiry-and-ttl.md) | Proposed |
| #245 | [globe-wallet: batched multi-send with atomic limits](./batched-send.md) | Proposed |
| #246 | [globe-wallet: scheduled and recurring payments](./scheduled-payments.md) | Proposed |
| #247 | [globe-wallet: version and feature introspection](./version-introspection.md) | Proposed |
| #376, #377 | [Pause scope and timelocked role grants](./pause-scope-and-role-timelock.md) | Implemented |
| — | [GlobeWallet protocol architecture](./architecture.md) | Reference (overview; wiring details in #92 note) |

Implementation status as of this index's last review:

- **Implemented:** the contract functions, events and tests described in the
  note are in the workspace and covered by `cargo test --workspace`.
- **Proposed:** design only; no contract code yet.
- **Decision record / Reference:** documents a decision or the overall
  architecture rather than an implementation task.
