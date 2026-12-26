# CI, releases and deployment

Nightly testnet E2E, signed releases, the Render blueprint, the OpenTelemetry collector and Docker Compose. Moved here from the root README.

## Nightly E2E on testnet

`.github/workflows/e2e-testnet-nightly.yml` runs the end-to-end suite against Stellar testnet on a nightly schedule.

- **Dedicated accounts per run.** Each run generates fresh keypairs and funds them from Friendbot, so runs never share state with previous runs or with the demo account in `.env.example`.
- **Cleanup.** After the suite finishes (success or failure), a cleanup step removes any trustlines and open offers created by the run's accounts, so testnet state does not accumulate and consecutive runs start from a clean slate.
- **Consecutive runs are independent.** If a run is interrupted before cleanup, the next run still starts clean because it uses new accounts; leftover state from an aborted run is harmless and ages out with testnet resets.

## Releases: signed artifacts and provenance

`.github/workflows/release.yml` only versions packages and writes changelogs via Changesets. Every npm package is `private` (proprietary LICENSE), so nothing is published, signed or attested. `.github/workflows/pr-package-signatures.yml` runs `npm audit signatures` on every pull request to verify registry signatures of installed dependencies.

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

## Render blueprint

`render.yaml` describes the backend deployment on Render.

- **Health checks.** The web service exposes a health check path (`/health`) that Render probes before routing traffic; deploys that fail the probe are not promoted.
- **Autoscaling.** The service is configured with autoscaling bounds (minimum and maximum instances) driven by CPU/memory utilization, so traffic spikes scale out and idle periods scale back in.
- **Preview environments.** Pull requests can spin up isolated preview environments from the blueprint, with their own service instances and environment variables, torn down when the PR closes.

## Observability: OpenTelemetry collector

`otel-collector-config.yaml` configures the OpenTelemetry collector used for traces and metrics.

- **Tail sampling.** The collector buffers spans and tail-samples: all traces containing errors are kept, while successful traces are sampled at a reduced rate to control cost.
- **PII scrubbing.** Attribute processors drop or redact PII-bearing attributes (for example user identifiers, email addresses, and request bodies) before export, so telemetry backends never receive personal data.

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
(`--profile chaos`); see [`backend/docs/testing/e2e-local-testing.md`](../../backend/docs/testing/e2e-local-testing.md)
and [`backend/docs/testing/chaos-testing.md`](../../backend/docs/testing/chaos-testing.md).
