# Backend design notes

Design notes written before implementation, as the issue guidelines require
("write a short design note … before the bulk of the implementation"). Each
note covers scope, the current state of the code, the proposed design, the
threat model, the data model, failure modes, the test plan and what is out of
scope. Link the note from the PR that implements it, and update the status in
both the note and this index when the implementation changes.

| Issue | Note | Status | Size | Depends on |
|---|---|---|---|---|
| #254 | [Deprecated route cleanup and API sunset automation](./deprecation-sunset-automation.md) | Proposed | L | none |
| #255 | [Locale middleware: safe Accept-Language negotiation](./locale-negotiation.md) | Proposed | M | none |
| #253 | [Dev routes: guarantee they can't be enabled in production](./dev-routes-production-exclusion.md) | Proposed | S | none |
| #256 | [Error handler: safe messages, correlation ids, retryable classification](./256-error-handling.md) | Partially implemented | L | none |
| #257 | [Unified cache with stampede protection](./257-unified-cache.md) | Partially implemented | L | none |
| #258 | [Wallet and contract routes: thin handlers over a service layer](./258-route-service-layer.md) | Partial (read/send services extracted) | L | #256 (preferred) |
| #259 | [SEP-24 / SEP-6 anchor integration, with SEP-38 firm quotes and SEP-12 KYC](./259-anchor-integration.md) | Proposed (design only) | XL | #256, #257, #258 |
| #287 | [Fee estimate accuracy tracking (classic and Soroban resource fees)](./fee-estimate-accuracy.md) | Implemented | L | none |
| #195 | [Fee-sponsorship global budget and abuse controls](./fee-sponsorship-budget.md) | Implemented | M | none |
| #428 | [CSP report route abuse protection](./csp-report-abuse-protection.md) | Implemented | S | none |

Implementation status as of this index's last review:

- **Implemented:** the route/service and tests named in the note are on `main`.
- **Partially implemented:** some pieces have landed; the note lists what remains.
- **Proposed:** design only; no production code yet.

**Suggested order:** #256 → #257 → #258 → #259. The error envelope and the
cache are building blocks that the route refactor and the anchor work both use.
Doing #258 before #259 means the anchor routes start out as thin handlers
instead of adding a third large route file. #287 and #195 are independent and
can land in parallel.

#274 is independent of the route/cache work but reuses the #256 error envelope
and stable error codes for its blob API.

> **Note on line counts.** Some issues quote file sizes from an older commit
> (e.g. `wallet.ts` 674 lines, `jsonCache.ts`, `ttlCache.ts`). On `main`,
> `wallet.ts` is 344 lines, `contract.ts` is 118, and the cache module lives in
> `src/services/cache/`. These notes describe the code as it is on `main`.
