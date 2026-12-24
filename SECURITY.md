# Security Policy

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities.

Report them privately through GitHub's
[private vulnerability reporting](../../security/advisories/new) (Security tab, "Report a vulnerability").
Include a description and impact, reproduction steps or a proof of concept, and the
affected component (frontend, backend, contract, SDK) with the commit or version.

We aim to acknowledge reports within **3 business days** and to share a remediation plan
within **10 business days**. Never include real secret keys, seed phrases or user data in a
report. Testing must be limited to your own accounts on Stellar **testnet**.

## Supported Versions

Only the latest commit on `main` and the latest published SDK release receive security fixes.

## Security Controls (2026 baseline)

Mapped to OWASP Top 10:2025, OWASP ASVS 5.0, OWASP API Security Top 10 and the
Stellar/Soroban contract security guidance.

| Area | Control | Where |
|------|---------|-------|
| Supply chain (A03) | CodeQL (TypeScript, Rust, Actions) | `.github/workflows/codeql.yml` |
| Supply chain (A03) | Dependency review, lockfile source checks, npm signature checks, PR malware guard | `pr-security.yml`, `pr-package-signatures.yml`, `pr-malware-guard.yml` |
| Supply chain (A03) | OpenSSF Scorecard (weekly) | `.github/workflows/scorecard.yml` |
| Supply chain (A03) | Rust dependency policy (`cargo deny`) | `contract/deny.toml` |
| Misconfiguration (A02) | Helmet with API-only CSP (`default-src 'none'`), strict CORS allow-list, `trust proxy` hop count, small JSON body limits | `backend/src/app.ts` |
| Misconfiguration (A02) | Per-request nonce CSP, HSTS, `X-Frame-Options: DENY`, COOP, Permissions-Policy, no `X-Powered-By`, no public source maps | `frontend/src/proxy.ts`, `frontend/next.config.ts` |
| Access control (A01) | Authorisation matrix, row-level security, API keys | `backend/docs/security/authz-matrix.md`, `backend/docs/security/rls.md`, `backend/docs/api/api-keys.md` |
| Resource abuse (API4) | Global and per-account rate limits | `backend/docs/api/rate-limits.md`, `backend/docs/api/per-account-rate-limits.md` |
| Contracts | `require_auth` on privileged calls, constructor-bound admin (no front-runnable `initialize`), approved-WASM upgrades, time-locked recovery, `overflow-checks = true` in release | `contract/contracts/*`, `contract/Cargo.toml` |
| Copying | Proprietary licence, all rights reserved (SDK: MIT) | `LICENSE` |

The full threat model is in [backend/docs/security/security-model.md](backend/docs/security/security-model.md).
