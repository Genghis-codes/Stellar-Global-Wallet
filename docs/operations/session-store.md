# Session store

Sessions live in Redis, in `RedisRefreshTokenStore` (`backend/src/utils/jwt.ts`).
A separate `services/sessionStore.ts` used to exist; its revoke never reached these
sessions and it was deleted in December 2026.

## How it works

- **Issue.** SEP-10 or API-key login creates a session record (device metadata,
  `ipHash`, `userAgent`) and a refresh token linked to it. Access tokens carry the
  `session_id`. Keys expire through Redis TTL.
- **Rotate.** A refresh consumes the old token atomically (`GETDEL`), so two
  concurrent refreshes with one token cannot both succeed. A revoked session can
  never rotate.
- **Check.** `jwtAuth` calls `isSessionActive(sub, session_id)` on every
  authenticated request, with no local cache, so a revocation applies on all
  instances immediately. If Redis is unreachable the request gets
  `503 SERVICE_UNAVAILABLE` rather than a 401.
- **Revoke.** `revokeSession(sub, id)` and `revokeAllSessions(sub, keep?)`.
  Completing contract recovery (`recovery_completed`) revokes all of the old admin's
  sessions; GDPR erasure (`DELETE /api/v1/me/data`) revokes all of the account's
  sessions.

## Not implemented

- Refresh-token reuse detection: the `TOKEN_REUSE_DETECTED` error code exists, but
  a replayed (already consumed) token simply fails with a normal refresh error and
  does not revoke the family.
- There are no HTTP routes to list or revoke sessions (`listSessions` and
  `revokeSession` exist in code only).
