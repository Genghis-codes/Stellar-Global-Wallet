# Stellar Global Wallet

Monorepo containing the wallet app, backend API, contracts, and SDK.

## Getting started

```bash
git clone https://github.com/Genghis-codes/Stellar-Global-Wallet.git
cd Stellar-Global-Wallet/backend
cp .env.example .env          # testnet defaults + a live demo contract ID
npm install
npm run dev                   # API on http://localhost:4000
npm test                      # Jest suite
npm run type-check
# contracts
cd ../contract && cargo test --workspace
```

The `.env.example` points at a real testnet contract with a demo user, so read endpoints work without deploying anything.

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