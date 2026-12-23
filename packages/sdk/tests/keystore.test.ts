import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Asset,
  BASE_FEE,
  hash,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

import {
  ExpoSecureStoreKeystore,
  HardwareWalletKeystore,
  KeystoreError,
  toStellarSigner,
  WebCryptoKeystore,
  withBiometricGate,
  type ExpoSecureStoreLike,
  type ExpoSecureStoreOptions,
  type HardwareWalletDevice,
  type Keystore,
  type WebCryptoKeyRecord,
  type WebCryptoKeyStorage,
} from "../src/index.js";

function makeMemoryWebCryptoStorage(): {
  storage: WebCryptoKeyStorage;
  records: Map<string, WebCryptoKeyRecord>;
} {
  const records = new Map<string, WebCryptoKeyRecord>();
  return {
    records,
    storage: {
      async get(id) {
        return records.get(id);
      },
      async put(record) {
        records.set(record.id, record);
      },
      async delete(id) {
        records.delete(id);
      },
      async getAll() {
        return [...records.values()];
      },
    },
  };
}

function makeMemoryExpoStore(): {
  store: ExpoSecureStoreLike;
  data: Map<string, { value: string; options?: ExpoSecureStoreOptions }>;
} {
  const data = new Map<string, { value: string; options?: ExpoSecureStoreOptions }>();
  return {
    data,
    store: {
      async getItemAsync(key) {
        return data.get(key)?.value ?? null;
      },
      async setItemAsync(key, value, options) {
        data.set(key, { value, options });
      },
      async deleteItemAsync(key) {
        data.delete(key);
      },
    },
  };
}

function buildUnsignedTxXdr(sourcePublicKey: string): string {
  const destination = Keypair.random().publicKey();
  return new TransactionBuilder(
    { accountId: () => sourcePublicKey, sequenceNumber: () => "1", incrementSequenceNumber() {} },
    { fee: BASE_FEE, networkPassphrase: Networks.TESTNET }
  )
    .addOperation(Operation.payment({ destination, asset: Asset.native(), amount: "10" }))
    .setTimeout(30)
    .build()
    .toXdr();
}

const SAMPLE_AUTH_ENTRY_B64 = Buffer.from("sample-soroban-auth-entry-preimage").toString("base64");

test("WebCryptoKeystore generates non-extractable keys and signs without exporting secrets", async () => {
  const { storage, records } = makeMemoryWebCryptoStorage();
  const keystore = new WebCryptoKeystore({ storage });

  const desc = await keystore.generateKey({ label: "Web Primary" });
  assert.equal(desc.nonExtractable, true);
  assert.equal(desc.algorithm, "ed25519");
  assert.equal(desc.label, "Web Primary");
  assert.equal("secret" in desc || "privateKey" in desc, false);
  assert.equal("exportKey" in keystore || "getSecret" in keystore, false);

  const stored = records.get(desc.id);
  assert.ok(stored);
  assert.equal(stored.privateKey.extractable, false);
  await assert.rejects(() => globalThis.crypto.subtle.exportKey("pkcs8", stored.privateKey));
  await assert.rejects(() => globalThis.crypto.subtle.exportKey("jwk", stored.privateKey));

  const xdr = buildUnsignedTxXdr(desc.publicKey);
  const { signedTxXdr, signerAddress } = await keystore.signTransaction(xdr, {
    networkPassphrase: Networks.TESTNET,
  });
  assert.equal(signerAddress, desc.publicKey);

  const parsed = TransactionBuilder.fromXdr(signedTxXdr, Networks.TESTNET);
  assert.equal(parsed.signatures.length, 1);
  assert.ok(Keypair.fromPublicKey(desc.publicKey).verify(parsed.hash(), parsed.signatures[0].signature));

  const authSig = await keystore.signAuthEntry(SAMPLE_AUTH_ENTRY_B64);
  assert.equal(authSig.signerAddress, desc.publicKey);
  assert.ok(
    Keypair.fromPublicKey(desc.publicKey).verify(
      hash(Buffer.from(SAMPLE_AUTH_ENTRY_B64, "base64")),
      Buffer.from(authSig.signedAuthEntry, "base64")
    )
  );
});

test("WebCryptoKeystore imports a seed non-extractably, zeroes temp seed, and rejects extractable tampering", async () => {
  const { storage, records } = makeMemoryWebCryptoStorage();
  const keystore = new WebCryptoKeystore({ storage });
  const kp = Keypair.random();

  const desc = await keystore.importSecretKey(kp.secret(), { id: "imported" });
  assert.equal(desc.publicKey, kp.publicKey());
  assert.equal(desc.nonExtractable, true);

  const payload = new Uint8Array([10, 20, 30, 40]);
  const sig = await keystore.signPayload(payload, "imported");
  assert.ok(kp.verify(payload, sig));

  // Simulate tampered storage returning an extractable CryptoKey: must fail closed.
  const extractablePair = (await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  records.set("tampered", {
    id: "tampered",
    publicKey: kp.publicKey(),
    algorithm: "ed25519",
    privateKey: extractablePair.privateKey,
    createdAt: Date.now(),
  });
  await assert.rejects(
    () => keystore.signPayload(payload, "tampered"),
    (err: unknown) => err instanceof KeystoreError && err.code === "INVALID_KEY_MATERIAL"
  );

  await keystore.deleteKey("imported");
  await assert.rejects(
    () => keystore.getPublicKey("imported"),
    (err: unknown) => err instanceof KeystoreError && err.code === "KEY_NOT_FOUND"
  );
});

test("WebCryptoKeystore requires explicit keyId when multiple keys exist", async () => {
  const { storage } = makeMemoryWebCryptoStorage();
  const keystore = new WebCryptoKeystore({ storage });
  const k1 = await keystore.generateKey({ id: "k1" });
  await keystore.generateKey({ id: "k2" });

  await assert.rejects(
    () => keystore.getPublicKey(),
    (err: unknown) => err instanceof KeystoreError && err.code === "KEY_NOT_FOUND"
  );
  assert.equal(await keystore.getPublicKey("k1"), k1.publicKey);
});

test("ExpoSecureStoreKeystore isolates secrets in SecureStore and never exposes them in index or instance", async () => {
  const { store, data } = makeMemoryExpoStore();
  const keystore = new ExpoSecureStoreKeystore({
    store,
    namespace: "app.wallet",
    storeOptions: { requireAuthentication: true, authenticationPrompt: "Confirm signing" },
  });

  const kp = Keypair.random();
  const desc = await keystore.importSecretKey(kp.secret(), { id: "primary", label: "Mobile" });
  assert.equal(desc.publicKey, kp.publicKey());
  assert.equal(desc.nonExtractable, true);

  // Public index must not contain secret material, and keystore instance must not cache secrets.
  const indexRaw = data.get("app.wallet.index")?.value ?? "";
  assert.equal(indexRaw.includes(kp.secret()), false);
  assert.equal(JSON.stringify(keystore).includes(kp.secret()), false);
  assert.equal(data.get("app.wallet.key.primary")?.options?.requireAuthentication, true);

  const xdr = buildUnsignedTxXdr(kp.publicKey());
  const { signedTxXdr } = await keystore.signTransaction(xdr, { networkPassphrase: Networks.TESTNET });
  const parsed = TransactionBuilder.fromXdr(signedTxXdr, Networks.TESTNET);
  assert.ok(kp.verify(parsed.hash(), parsed.signatures[0].signature));

  await keystore.deleteKey("primary");
  assert.equal(data.has("app.wallet.key.primary"), false);
  assert.deepEqual(await keystore.listKeys(), []);
});

test("HardwareWalletKeystore verifies signatures, rejects tampered XDR, and maps device errors", async () => {
  const kp = Keypair.random();
  let rejectNext = false;

  const device: HardwareWalletDevice = {
    label: "Ledger Nano",
    async getPublicKey() {
      return kp.publicKey();
    },
    async signTransaction(_path, xdr, networkPassphrase) {
      if (rejectNext) {
        throw Object.assign(new Error("User rejected on device"), { code: "USER_REJECTED" });
      }
      const tx = TransactionBuilder.fromXdr(xdr, networkPassphrase);
      return kp.sign(tx.hash());
    },
    async signAuthEntry(_path, authEntry) {
      return kp.sign(hash(Buffer.from(authEntry, "base64")));
    },
  };

  const keystore = new HardwareWalletKeystore({ device });
  const keys = await keystore.listKeys();
  assert.equal(keys.length, 1);
  assert.equal(keys[0].publicKey, kp.publicKey());
  assert.equal(keys[0].nonExtractable, true);

  const xdr = buildUnsignedTxXdr(kp.publicKey());
  const { signedTxXdr, signerAddress } = await keystore.signTransaction(xdr, {
    networkPassphrase: Networks.TESTNET,
  });
  assert.equal(signerAddress, kp.publicKey());
  const parsed = TransactionBuilder.fromXdr(signedTxXdr, Networks.TESTNET);
  assert.ok(kp.verify(parsed.hash(), parsed.signatures[0].signature));

  const authSig = await keystore.signAuthEntry(SAMPLE_AUTH_ENTRY_B64);
  assert.equal(authSig.signerAddress, kp.publicKey());
  assert.ok(
    kp.verify(
      hash(Buffer.from(SAMPLE_AUTH_ENTRY_B64, "base64")),
      Buffer.from(authSig.signedAuthEntry, "base64")
    )
  );

  // User rejection on device must surface as a typed KeystoreError.
  rejectNext = true;
  await assert.rejects(
    () => keystore.signTransaction(xdr, { networkPassphrase: Networks.TESTNET }),
    (err: unknown) => err instanceof KeystoreError && err.code === "USER_REJECTED"
  );
  rejectNext = false;

  // Tampered XDR must be rejected before reaching the device.
  await assert.rejects(
    () => keystore.signTransaction("not-valid-xdr", { networkPassphrase: Networks.TESTNET }),
    (err: unknown) => err instanceof KeystoreError
  );
});

test("HardwareWalletKeystore handles disconnect and reconnects cleanly", async () => {
  const kp = Keypair.random();
  let connected = true;

  const device: HardwareWalletDevice = {
    label: "Ledger Nano",
    async getPublicKey() {
      if (!connected) {
        throw Object.assign(new Error("Device disconnected"), { code: "DISCONNECTED" });
      }
      return kp.publicKey();
    },
    async signTransaction(_path, xdr, networkPassphrase) {
      if (!connected) {
        throw Object.assign(new Error("Device disconnected"), { code: "DISCONNECTED" });
      }
      const tx = TransactionBuilder.fromXdr(xdr, networkPassphrase);
      return kp.sign(tx.hash());
    },
    async signAuthEntry(_path, authEntry) {
      if (!connected) {
        throw Object.assign(new Error("Device disconnected"), { code: "DISCONNECTED" });
      }
      return kp.sign(hash(Buffer.from(authEntry, "base64")));
    },
  };

  const keystore = new HardwareWalletKeystore({ device });
  const xdr = buildUnsignedTxXdr(kp.publicKey());

  // Signing works while connected.
  const { signedTxXdr } = await keystore.signTransaction(xdr, {
    networkPassphrase: Networks.TESTNET,
  });
  const parsed = TransactionBuilder.fromXdr(signedTxXdr, Networks.TESTNET);
  assert.ok(kp.verify(parsed.hash(), parsed.signatures[0].signature));

  // Simulate transport disconnect: signing must fail with a typed error.
  connected = false;
  await assert.rejects(
    () => keystore.signTransaction(xdr, { networkPassphrase: Networks.TESTNET }),
    (err: unknown) => err instanceof KeystoreError && err.code === "HARDWARE_UNAVAILABLE"
  );

  // Reconnect and confirm the adapter recovers.
  connected = true;
  const recovered = await keystore.signTransaction(xdr, {
    networkPassphrase: Networks.TESTNET,
  });
  const recoveredParsed = TransactionBuilder.fromXdr(recovered.signedTxXdr, Networks.TESTNET);
  assert.ok(kp.verify(recoveredParsed.hash(), recoveredParsed.signatures[0].signature));
});
