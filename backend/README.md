# Backend

## Telemetry

Tracing is configured via environment variables:

- `TELEMETRY_ENABLED` — enable/disable tracing (default: `false`).
- `TELEMETRY_SAMPLING_RATE` — trace sampling ratio between `0` and `1` (default: `1`).

Span attributes are scrubbed against an allowlist before export. Addresses, secrets, and other PII are never attached to spans.
