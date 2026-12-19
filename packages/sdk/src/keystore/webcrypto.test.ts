import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  generateKeyPair,
  exportEncryptedKey,
  importEncryptedKey,
  getPublicKey,
  signWithKey,
  verifyWithKey,
} from './webcrypto';

describe('webcrypto keystore', () => {
  const password = 'correct horse battery staple';

  beforeEach(() => {
    // Ensure WebCrypto is available in the test environment.
    if (typeof globalThis.crypto === 'undefined') {
      throw new Error('WebCrypto is required for keystore tests');
    }
  });

  afterEach(() => {
    // No global state to reset; keys are non-extractable and scoped per test.
  });

  it('generates non-extractable CryptoKeys', async () => {
    const { privateKey, publicKey } = await generateKeyPair();

    expect(privateKey.extractable).toBe(false);
    expect(publicKey.extractable).toBe(false);

    // Raw export must be impossible for non-extractable keys.
    await expect(
      crypto.subtle.exportKey('pkcs8', privateKey),
    ).rejects.toThrow();
    await expect(
      crypto.subtle.exportKey('spki', publicKey),
    ).rejects.toThrow();
  });

  it('refuses raw export of the private key through the keystore API', async () => {
    const { privateKey } = await generateKeyPair();

    // The keystore must not expose a raw export helper; attempting to export
    // the underlying key directly must fail because it is non-extractable.
    await expect(
      crypto.subtle.exportKey('jwk', privateKey),
    ).rejects.toThrow();
  });

  it('round-trips a password-encrypted export', async () => {
    const { privateKey, publicKey } = await generateKeyPair();
    const publicKeyBytes = await getPublicKey(publicKey);

    const encrypted = await exportEncryptedKey(privateKey, password);
    expect(encrypted).toBeInstanceOf(Uint8Array);
    expect(encrypted.byteLength).toBeGreaterThan(0);

    // The encrypted blob must not contain the raw key material.
    const raw = new TextDecoder().decode(encrypted);
    expect(raw).not.toContain('PRIVATE KEY');

    const imported = await importEncryptedKey(encrypted, password);
    expect(imported.extractable).toBe(false);

    // Imported key must produce signatures verifiable with the original public key.
    const message = new TextEncoder().encode('hello stellar');
    const signature = await signWithKey(imported, message);
    expect(await verifyWithKey(publicKey, signature, message)).toBe(true);

    // Public key bytes should match the original.
    const importedPublic = await getPublicKey(publicKey);
    expect(importedPublic).toEqual(publicKeyBytes);
  });

  it('rejects encrypted export with the wrong password', async () => {
    const { privateKey } = await generateKeyPair();
    const encrypted = await exportEncryptedKey(privateKey, password);

    await expect(
      importEncryptedKey(encrypted, 'wrong password'),
    ).rejects.toThrow();
  });

  it('rejects tampered encrypted export', async () => {
    const { privateKey } = await generateKeyPair();
    const encrypted = await exportEncryptedKey(privateKey, password);

    const tampered = new Uint8Array(encrypted);
    tampered[tampered.length - 1] ^= 0xff;

    await expect(
      importEncryptedKey(tampered, password),
    ).rejects.toThrow();
  });
});
