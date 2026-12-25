# Overhaul decisions

- Platform/CI: GitHub Actions pinned to commit SHAs (tag in comment) and Docker base images pinned to digests. Kept: Dependabot/Renovate bumps both.
- Platform/CI: Node unified on 22 LTS (.nvmrc + node-version-file, engines >=22.19.0), pnpm 10.33.0 / npm 10.9 via packageManager. Kept: one toolchain across SI, SCP and SGW (.github/TOOLCHAIN.md).
- Platform/CI: least-privilege `permissions:` (write scopes moved to the jobs that use them) and `${{ github.workflow }}-PR` concurrency (cancel-in-progress only for pull_request). Kept. Job names unchanged.
- Platform/CI: Dependabot kept as the only update tool, now also covering the composite action. backend/Dockerfile moved from node:26-slim back to node:22-slim so the image matches the Node CI tests on; Node majors on the image are held.
- Platform/CI: shared .github/actions/setup-stellar-cli (same file as SCP) replaces 4 inline stellar-cli installs. pr-security.yml keeps a literal node-version 22 (pull_request_target must not read the PR checkout).
