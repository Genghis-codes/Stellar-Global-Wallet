import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";
import { createClient, RedisClientType } from "redis";
import { config } from "../config";
import { getCurrentKey, findKeyByKid } from "./jwtKeys";
import { UnauthorizedError } from "../errors/appError";

export type AuthMethod = "api-key" | "sep10";

interface TokenPayload {
  sub: string;
  type: "access" | "refresh";
  auth_method?: AuthMethod;
  /** Session the token belongs to, checked against the revocation list (#200). */
  session_id?: string;
}

interface RefreshRecord {
  sub: string;
  revoked: boolean;
  sessionId: string;
  /** Carried across rotations so refreshed access tokens keep auth_method. */
  authMethod?: AuthMethod;
}

/**
 * Metadata captured when a refresh token (and therefore a session) is
 * created. `ipHash` is a hash of the client IP, never the raw address, so
 * the session listing can show "where" without storing PII (issue #37).
 */
export interface SessionMetadata {
  userAgent?: string;
  ipHash?: string;
  /** How the session was established; set when the session is created. */
  authMethod?: AuthMethod;
}

/**
 * A first-class session record as exposed to clients via
 * `GET /auth/sessions`. `id` is the session id (not the refresh token),
 * so it is safe to return to the client and to use in
 * `DELETE /auth/sessions/:id`.
 */
export interface SessionInfo {
  id: string;
  userAgent: string | null;
  ipHash: string | null;
  createdAt: string;
  lastUsedAt: string;
}

const ACCESS_EXPIRY = "15m";
const REFRESH_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const REFRESH_KEY_PREFIX = `orbit-wal:${config.STELLAR_NETWORK}:refresh-token:`;
const SESSION_KEY_PREFIX = `orbit-wal:${config.STELLAR_NETWORK}:session:`;
const ACCOUNT_SESSIONS_KEY_PREFIX = `orbit-wal:${config.STELLAR_NETWORK}:account-sessions:`;
/** Tombstone left by a rotation: presenting a rotated token again is reuse. */
const USED_REFRESH_KEY_PREFIX = `orbit-wal:${config.STELLAR_NETWORK}:refresh-token-used:`;

/**
 * Atomically consume a refresh token and leave a tombstone holding its
 * record, so a later replay of the same token can be told apart from a
 * token that never existed.
 */
const CONSUME_REFRESH_SCRIPT = `
local v = redis.call('GETDEL', KEYS[1])
if v then redis.call('SET', KEYS[2], v, 'PX', ARGV[1]) end
return v
`;

/**
 * Raised when a refresh token that was already rotated is presented again.
 * The token was either stolen or replayed, so the whole session (every
 * token descended from the same login) has been revoked.
 */
export class TokenReuseError extends UnauthorizedError {
  constructor() {
    super(
      "Refresh token was already used; the session has been revoked",
      "TOKEN_REUSE_DETECTED"
    );
  }
}

export function generateAccessToken(sub: string, authMethod?: AuthMethod, sessionId?: string): string {
  const payload: TokenPayload & { session_id?: string } = { sub, type: "access" };
  if (authMethod) payload.auth_method = authMethod;
  if (sessionId) payload.session_id = sessionId;
  // Sign with the current RSA private key; embed the kid so verifiers can
  // fetch the right public key from the JWKS endpoint (#199).
  const signingKey = getCurrentKey();
  return jwt.sign(payload, signingKey.privateKey.export({ type: "pkcs8", format: "pem" }) as string, {
    algorithm: "RS256",
    expiresIn: ACCESS_EXPIRY,
    keyid: signingKey.kid,
  });
}

export function verifyAccessToken(token: string): TokenPayload {
  // Decode the header to find the kid, then pick the right public key (#199).
  const decoded = jwt.decode(token, { complete: true });
  const header = decoded?.header;
  const kid = typeof header?.kid === "string" ? header.kid : undefined;

  // Reject anything that is not explicitly RS256 before touching keys. This
  // blocks `alg: none` and HS/RS confusion (a token signed with HMAC using the
  // public key as the secret) regardless of what the header claims (#421).
  if (!header || header.alg !== "RS256") {
    throw new jwt.JsonWebTokenError("invalid algorithm");
  }

  // A kid that is present but unknown must not silently fall back to the
  // current key — that would let a token signed by a retired/foreign key be
  // accepted, or mask key-rotation mistakes (#421).
  if (kid !== undefined) {
    const key = findKeyByKid(kid);
    if (!key) {
      throw new jwt.JsonWebTokenError("unknown kid");
    }
    return assertAccessPayload(
      jwt.verify(token, key.publicKey.export({ type: "spki", format: "pem" }) as string, {
        algorithms: ["RS256"],
      })
    );
  }

  // Fallback: try the current key (handles tokens where kid header is missing).
  const currentKey = getCurrentKey();
  return assertAccessPayload(
    jwt.verify(token, currentKey.publicKey.export({ type: "spki", format: "pem" }) as string, {
      algorithms: ["RS256"],
    })
  );
}

/** Only `type: "access"` tokens with a subject may authenticate a request. */
function assertAccessPayload(payload: string | jwt.JwtPayload): TokenPayload {
  if (
    typeof payload !== "object" ||
    payload === null ||
    payload.type !== "access" ||
    typeof payload.sub !== "string" ||
    payload.sub.length === 0
  ) {
    throw new jwt.JsonWebTokenError("not an access token");
  }
  return payload as unknown as TokenPayload;
}

/**
 * Redis-backed refresh-token store (issue #74). Replaces the old
 * process-local `Map` so refresh tokens survive restarts/deploys and are
 * visible to every instance sharing the same REDIS_URL.
 *
 * Expiry is modeled with Redis's own TTL (PX) rather than a stored
 * `expiresAt` field plus a manual sweep — Redis reclaims the key itself,
 * so there's no equivalent of the old `setInterval` sweep needed here.
 * Revocation is a `DEL`, but a `revoked` flag is still stored (write-then-
 * check) to keep provenance identical to the read-then-write shape the
 * old code had and to guard a narrow race between GET and DEL.
 *
 * Sessions (issue #37): every refresh token is now linked to a session
 * row keyed by `sessionId`. The session record holds device metadata and
 * is indexed per-account so `GET /auth/sessions` and revoke-all can find
 * every active session for a user. Revoking a session deletes its refresh
 * token, so a revoked session can never rotate again.
 */
export class RedisRefreshTokenStore {
  private connectPromise?: Promise<void>;

  constructor(private readonly client: RedisClientType) {}

  private key(token: string): string {
    return `${REFRESH_KEY_PREFIX}${token}`;
  }

  private usedKey(token: string): string {
    return `${USED_REFRESH_KEY_PREFIX}${token}`;
  }

  private sessionKey(sessionId: string): string {
    return `${SESSION_KEY_PREFIX}${sessionId}`;
  }

  private accountSessionsKey(sub: string): string {
    return `${ACCOUNT_SESSIONS_KEY_PREFIX}${sub}`;
  }

  private async ensureConnected(): Promise<void> {
    if (this.client.isOpen) return;
    if (!this.connectPromise) {
      // Clear the cached promise once it settles: a failed connect must not
      // be replayed to every later caller, or one Redis blip at startup
      // would break login/refresh until the process restarts.
      this.connectPromise = this.client
        .connect()
        .then(() => undefined)
        .finally(() => {
          this.connectPromise = undefined;
        });
    }
    await this.connectPromise;
  }

  private async createSession(
    sub: string,
    metadata: SessionMetadata
  ): Promise<{ sessionId: string; token: string }> {
    const sessionId = randomUUID();
    const token = randomUUID();
    const now = new Date().toISOString();
    const record: RefreshRecord = { sub, revoked: false, sessionId, authMethod: metadata.authMethod };
    const session: SessionInfo = {
      id: sessionId,
      userAgent: metadata.userAgent ?? null,
      ipHash: metadata.ipHash ?? null,
      createdAt: now,
      lastUsedAt: now,
    };

    await this.client.set(this.key(token), JSON.stringify(record), {
      PX: REFRESH_EXPIRY_MS,
    });
    await this.client.set(this.sessionKey(sessionId), JSON.stringify(session), {
      PX: REFRESH_EXPIRY_MS,
    });
    await this.client.sAdd(this.accountSessionsKey(sub), sessionId);
    await this.client.pExpire(this.accountSessionsKey(sub), REFRESH_EXPIRY_MS);

    return { sessionId, token };
  }

  async generate(sub: string, metadata: SessionMetadata = {}): Promise<string> {
    return (await this.generateSession(sub, metadata)).token;
  }

  async generateSession(
    sub: string,
    metadata: SessionMetadata = {}
  ): Promise<{ sessionId: string; token: string }> {
    await this.ensureConnected();
    return this.createSession(sub, metadata);
  }

  async rotate(
    oldToken: string,
    metadata: SessionMetadata = {}
  ): Promise<{ sub: string; token: string; sessionId: string; authMethod?: AuthMethod } | null> {
    await this.ensureConnected();
    // GETDEL consumes the token atomically: two concurrent refreshes with
    // the same token can no longer both read it before either deletes it,
    // which would mint two live sessions from one (possibly stolen) token.
    //
    // The consumed token leaves a tombstone. If a token comes back after it
    // was rotated, someone holds a copy (theft or replay): revoke the whole
    // session family and tell the caller (OAuth 2.0 Security BCP, 4.14).
    const raw = (await this.client.eval(CONSUME_REFRESH_SCRIPT, {
      keys: [this.key(oldToken), this.usedKey(oldToken)],
      arguments: [String(REFRESH_EXPIRY_MS)],
    })) as string | null;
    if (!raw) {
      const used = await this.client.get(this.usedKey(oldToken));
      if (!used) return null;
      const usedRecord = JSON.parse(used) as RefreshRecord;
      await this.revokeSession(usedRecord.sub, usedRecord.sessionId);
      console.warn(
        `[auth] refresh token reuse detected; revoked session ${usedRecord.sessionId}`
      );
      throw new TokenReuseError();
    }
    const record = JSON.parse(raw) as RefreshRecord;
    if (record.revoked) return null;

    // A session that has been revoked (e.g. via revoke-all) must not be
    // able to rotate even if a stale refresh token still exists.
    const sessionRaw = await this.client.get(this.sessionKey(record.sessionId));
    if (!sessionRaw) return null;

    const token = randomUUID();
    const now = new Date().toISOString();
    const nextRecord: RefreshRecord = {
      sub: record.sub,
      revoked: false,
      sessionId: record.sessionId,
      authMethod: record.authMethod,
    };
    await this.client.set(this.key(token), JSON.stringify(nextRecord), {
      PX: REFRESH_EXPIRY_MS,
    });

    const session = JSON.parse(sessionRaw) as SessionInfo;
    const updated: SessionInfo = {
      ...session,
      lastUsedAt: now,
      userAgent: metadata.userAgent ?? session.userAgent,
      ipHash: metadata.ipHash ?? session.ipHash,
    };
    await this.client.set(this.sessionKey(record.sessionId), JSON.stringify(updated), {
      PX: REFRESH_EXPIRY_MS,
    });

    return { sub: record.sub, token, sessionId: record.sessionId, authMethod: record.authMethod };
  }

  async revoke(token: string): Promise<void> {
    await this.ensureConnected();
    const raw = await this.client.get(this.key(token));
    await this.client.del(this.key(token));
    if (!raw) return;
    const record = JSON.parse(raw) as RefreshRecord;
    await this.revokeSession(record.sub, record.sessionId);
  }

  async getSub(token: string): Promise<string | null> {
    await this.ensureConnected();
    const raw = await this.client.get(this.key(token));
    if (!raw) return null;
    const record = JSON.parse(raw) as RefreshRecord;
    return record.revoked ? null : record.sub;
  }

  async getSessionId(token: string): Promise<string | null> {
    await this.ensureConnected();
    const raw = await this.client.get(this.key(token));
    if (!raw) return null;
    const record = JSON.parse(raw) as RefreshRecord;
    return record.revoked ? null : record.sessionId;
  }

  async listSessions(sub: string): Promise<SessionInfo[]> {
    await this.ensureConnected();
    const ids = await this.client.sMembers(this.accountSessionsKey(sub));
    if (ids.length === 0) return [];

    const sessions: SessionInfo[] = [];
    for (const id of ids) {
      const raw = await this.client.get(this.sessionKey(id));
      if (!raw) {
        // Session expired or was revoked; prune the stale index entry.
        await this.client.sRem(this.accountSessionsKey(sub), id);
        continue;
      }
      sessions.push(JSON.parse(raw) as SessionInfo);
    }
    return sessions.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }

  /**
   * Revoke a single session, but only if it belongs to `sub`. Returns
   * `true` when a session was revoked, `false` when it did not exist or
   * belonged to another account (deny-by-default, issue #37).
   */
  async revokeSession(sub: string, sessionId: string): Promise<boolean> {
    await this.ensureConnected();
    const isMember = await this.client.sIsMember(
      this.accountSessionsKey(sub),
      sessionId
    );
    if (!isMember) return false;

    await this.client.del(this.sessionKey(sessionId));
    await this.client.sRem(this.accountSessionsKey(sub), sessionId);
    // The session's current refresh token can no longer rotate (rotate
    // checks the session record), so nothing else needs deleting.
    return true;
  }

  /** True while the session exists and belongs to `sub` (not revoked/expired). */
  async isSessionActive(sub: string, sessionId: string): Promise<boolean> {
    await this.ensureConnected();
    const [isMember, exists] = await Promise.all([
      this.client.sIsMember(this.accountSessionsKey(sub), sessionId),
      this.client.exists(this.sessionKey(sessionId)),
    ]);
    return Boolean(isMember) && exists === 1;
  }

  /**
   * Revoke every session for `sub` except `keepSessionId` (the caller's
   * current session). Returns the number of sessions revoked.
   */
  async revokeAllSessions(sub: string, keepSessionId?: string): Promise<number> {
    await this.ensureConnected();
    const ids = await this.client.sMembers(this.accountSessionsKey(sub));
    let revoked = 0;
    for (const id of ids) {
      if (keepSessionId && id === keepSessionId) continue;
      await this.client.del(this.sessionKey(id));
      await this.client.sRem(this.accountSessionsKey(sub), id);
      revoked += 1;
    }
    return revoked;
  }
}

let defaultClient: RedisClientType | undefined;
function getDefaultClient(): RedisClientType {
  if (!defaultClient) {
    defaultClient = createClient({ url: config.REDIS_URL });
    defaultClient.on("error", (err) => {
      console.error("[jwt refresh store] redis client error", err);
    });
  }
  return defaultClient;
}

let defaultStore: RedisRefreshTokenStore | undefined;
function getDefaultStore(): RedisRefreshTokenStore {
  if (!defaultStore) {
    defaultStore = new RedisRefreshTokenStore(getDefaultClient());
  }
  return defaultStore;
}

export async function generateRefreshToken(
  sub: string,
  metadata: SessionMetadata = {}
): Promise<string> {
  return getDefaultStore().generate(sub, metadata);
}

/**
 * Issues a refresh token and an access token bound to the same session, so
 * the access token carries `session_id` and is rejected by jwtAuth as soon
 * as the session is revoked (not only after the first refresh).
 */
export async function generateTokenPair(
  sub: string,
  metadata: SessionMetadata = {}
): Promise<{ accessToken: string; refreshToken: string; sessionId: string }> {
  const { sessionId, token } = await getDefaultStore().generateSession(sub, metadata);
  return {
    accessToken: generateAccessToken(sub, metadata.authMethod, sessionId),
    refreshToken: token,
    sessionId,
  };
}

export async function rotateRefreshToken(
  oldToken: string,
  metadata: SessionMetadata = {}
): Promise<{ accessToken: string; refreshToken: string; sessionId: string } | null> {
  const result = await getDefaultStore().rotate(oldToken, metadata);
  if (!result) return null;
  return {
    accessToken: generateAccessToken(result.sub, result.authMethod, result.sessionId),
    refreshToken: result.token,
    sessionId: result.sessionId,
  };
}

/** Whether an access token's `session_id` still names a live session of `sub`. */
export async function isSessionActive(sub: string, sessionId: string): Promise<boolean> {
  return getDefaultStore().isSessionActive(sub, sessionId);
}

export async function revokeRefreshToken(token: string): Promise<void> {
  await getDefaultStore().revoke(token);
}

export async function listSessions(sub: string): Promise<SessionInfo[]> {
  return getDefaultStore().listSessions(sub);
}

export async function revokeSession(sub: string, sessionId: string): Promise<boolean> {
  return getDefaultStore().revokeSession(sub, sessionId);
}

export async function revokeAllSessions(
  sub: string,
  keepSessionId?: string
): Promise<number> {
  return getDefaultStore().revokeAllSessions(sub, keepSessionId);
}

/** Close the shared session-store connection (graceful shutdown, tests). */
export async function closeRefreshTokenStore(): Promise<void> {
  const client = defaultClient;
  defaultClient = undefined;
  defaultStore = undefined;
  if (client?.isOpen) await client.quit();
}
