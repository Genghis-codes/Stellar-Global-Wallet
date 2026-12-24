# Toolchain versions

Same versions across Stellar-Global-Wallet, stellar-insights and
stellar-creator-portfolio. Change them in every place listed below, in one commit.

| Tool | Version | Pinned in |
|------|---------|-----------|
| Node.js | 22 LTS | `.nvmrc` (CI reads it via `node-version-file: .nvmrc`), `engines.node` in every `package.json`, `backend/Dockerfile` base image |
| npm | 10.9.x (ships with Node 22) | `packageManager` in the root `package.json` |
| stellar-cli | 30.1.0 | `.github/actions/setup-stellar-cli` (`version` input default) |

Notes:
- `pr-security.yml` passes `node-version: 22` as a literal on purpose. Under
  `pull_request_target` it must not read `.nvmrc` from the untrusted PR checkout.
- GitHub Actions are pinned to commit SHAs, with the tag in a trailing comment.
  Docker base images are pinned to digests.
- Dependency updates come from Dependabot only (`.github/dependabot.yml`). It
  bumps SHAs and digests, but it ignores Node major bumps on the Docker image so
  that Node versions move together.
