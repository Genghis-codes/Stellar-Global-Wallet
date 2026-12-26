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

- **Reuse detection.** Rotation consumes the token and leaves a tombstone
  (`refresh-token-used:<token>`, same 7-day TTL) in one Lua script, so the
  consume and the tombstone are atomic. Presenting a rotated token again
  revokes that session (every token descended from the same login) and
  returns `401 TOKEN_REUSE_DETECTED`; the legitimate holder's newer tokens
  stop working too, so whoever has the real device signs in again. A token
  that was never issued, or has expired, is still `401 REFRESH_TOKEN_INVALID`.
  Trade-off: two tabs refreshing with the same token at the same moment count
  as reuse. Clients should serialise refreshes.

## HTTP routes

All need a Bearer access token and only touch the caller's own sessions.

| Route | Result |
| --- | --- |
| `GET /api/v1/me/sessions` | `{ sessions: [{ id, userAgent, createdAt, lastUsedAt, current }] }`, newest first. `ipHash` is not returned. |
| `DELETE /api/v1/me/sessions/:id` | `204`; `404` if the session is not the caller's; `400` if `id` is not a UUID. |
| `DELETE /api/v1/me/sessions` | Revokes every session except the current one; `{ revoked: n }`. |

Revocation is checked by `jwtAuth` on every request, so a revoked session's
access token is rejected (`401 SESSION_REVOKED`) on every instance at once.
