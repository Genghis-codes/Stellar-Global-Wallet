# Backend

Express + TypeScript API for the Stellar Global Wallet.

Design notes live in [`docs/design/README.md`](docs/design/README.md), indexed
with their implementation status. Other backend docs are grouped under
[`docs/`](docs/): `api/` (endpoints, pagination, rate limits, errors),
`realtime/` (SSE and event streams), `stellar/` (Horizon, Soroban, signing,
submission), `security/` (auth, RLS, CSP, authz matrix), `testing/` (chaos,
local E2E) and `operations/` (environments, performance, concurrency).

Tracing is configured via environment variables:

```bash
cp .env.example .env   # testnet defaults + a live demo contract ID
npm install
npm run dev            # API on http://localhost:4000
npm test               # Jest suite
npm run type-check
```

## Docker Compose

From the repo root:

```bash
cp backend/.env.example backend/.env
docker compose up --build
```

Compose healthchecks Postgres and Redis and waits for them before starting the
one-shot `seed` service (`npm run seed:demo --workspace backend`). The backend
starts after seeding completes successfully; re-run seeding with
`docker compose up seed`.

## Network fees endpoint

`GET /api/network/fees` returns fee guidance for both classic Stellar transactions and Soroban contract calls.

Response shape:

```json
{
  "baseFee": "100",
  "feePercentiles": {
    "p10": "100",
    "p50": "100",
    "p90": "200"
  },
  "soroban": {
    "inclusionFeePercentiles": {
      "p10": "100",
      "p50": "150",
      "p90": "300"
    },
    "resourceFeePercentiles": {
      "p10": "1000",
      "p50": "2500",
      "p90": "5000"
    }
  }
}
```

- Classic fee percentiles come from Horizon's fee stats.
- The `soroban` section is populated from the Soroban RPC `getFeeStats` method and exposes inclusion fee percentiles (and resource fee percentiles when the RPC reports them) for contract calls.
- Soroban fee stats are cached briefly (a few seconds) to avoid hammering the RPC on every request. If the RPC is unavailable, the `soroban` section is omitted and the classic fields are still returned.
