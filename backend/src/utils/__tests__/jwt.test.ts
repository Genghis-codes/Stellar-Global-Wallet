import jwt from 'jsonwebtoken';
import { generateKeyPairSync } from 'crypto';
import { generateAccessToken, verifyAccessToken } from '../jwt';
import { getCurrentKey } from '../jwtKeys';

// Negative tests for access-token verification (#421). Signing keys come from
// the ephemeral test keypair jwtKeys creates under Jest.
describe('JWT utils negative tests', () => {
  const privatePem = () =>
    getCurrentKey().privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const publicPem = () =>
    getCurrentKey().publicKey.export({ type: 'spki', format: 'pem' }) as string;

  describe('alg: none rejection', () => {
    const unsigned = (signature: string) => {
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(
        JSON.stringify({ sub: 'user-1', type: 'access', iat: Math.floor(Date.now() / 1000) })
      ).toString('base64url');
      return `${header}.${payload}.${signature}`;
    };

    it('rejects an unsigned token with alg none', () => {
      expect(() => verifyAccessToken(unsigned(''))).toThrow();
    });

    it('rejects alg none even when a signature segment is present', () => {
      expect(() => verifyAccessToken(unsigned('ZmFrZQ'))).toThrow();
    });
  });

  describe('HS/RS algorithm confusion', () => {
    it('rejects an HS256 token signed with the public key as the HMAC secret', () => {
      const token = jwt.sign({ sub: 'user-1', type: 'access' }, publicPem(), {
        algorithm: 'HS256',
        expiresIn: '15m',
        keyid: getCurrentKey().kid,
      });
      expect(() => verifyAccessToken(token)).toThrow();
    });

    it('rejects an HS256 token signed with an arbitrary secret', () => {
      const token = jwt.sign({ sub: 'user-1', type: 'access' }, 'attacker-secret', {
        algorithm: 'HS256',
        expiresIn: '15m',
      });
      expect(() => verifyAccessToken(token)).toThrow();
    });

    it('rejects an RS256 token signed with a foreign key under the current kid', () => {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const token = jwt.sign({ sub: 'user-1', type: 'access' }, privateKey, {
        algorithm: 'RS256',
        expiresIn: '15m',
        keyid: getCurrentKey().kid,
      });
      expect(() => verifyAccessToken(token)).toThrow();
    });
  });

  describe('unknown kid handling', () => {
    it('rejects a token whose kid is not in the key set', () => {
      const token = jwt.sign({ sub: 'user-1', type: 'access' }, privatePem(), {
        algorithm: 'RS256',
        expiresIn: '15m',
        keyid: 'unknown-kid',
      });
      expect(() => verifyAccessToken(token)).toThrow('unknown kid');
    });
  });

  describe('expired tokens', () => {
    it('rejects an expired access token', () => {
      const token = jwt.sign(
        { sub: 'user-1', type: 'access', iat: Math.floor(Date.now() / 1000) - 3600 },
        privatePem(),
        { algorithm: 'RS256', expiresIn: '-1s', keyid: getCurrentKey().kid }
      );
      expect(() => verifyAccessToken(token)).toThrow();
    });
  });

  describe('token type confusion', () => {
    it('rejects a correctly signed token whose type is not "access"', () => {
      const token = jwt.sign({ sub: 'user-1', type: 'refresh' }, privatePem(), {
        algorithm: 'RS256',
        expiresIn: '15m',
        keyid: getCurrentKey().kid,
      });
      expect(() => verifyAccessToken(token)).toThrow('not an access token');
    });

    it('rejects a correctly signed token without a subject', () => {
      const token = jwt.sign({ type: 'access' }, privatePem(), {
        algorithm: 'RS256',
        expiresIn: '15m',
        keyid: getCurrentKey().kid,
      });
      expect(() => verifyAccessToken(token)).toThrow('not an access token');
    });
  });

  describe('valid tokens still verify', () => {
    it('verifies a freshly signed access token', () => {
      const decoded = verifyAccessToken(generateAccessToken('user-1', 'sep10', 'session-1'));
      expect(decoded).toMatchObject({
        sub: 'user-1',
        type: 'access',
        auth_method: 'sep10',
        session_id: 'session-1',
      });
    });
  });
});
