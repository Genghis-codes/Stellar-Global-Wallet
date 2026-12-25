// #283 — Secrets management and rotation.
//
// Secrets (JWT keys, sponsor keys, SMTP credentials) used to be plain env
// vars baked into the Render service definition, so rotating any of them
// required a redeploy and a leak exposed everything at once. This module
// introduces a small provider abstraction so the same config surface can be
// sourced from env vars (default, dev/test), HashiCorp Vault, or AWS Secrets
// Manager.
//
// Boot: index.ts calls `loadSecretsIntoEnv()` before anything parses
// process.env, so values from Vault / AWS Secrets Manager are validated by
// the same zod schema as plain env vars. Rotation takes effect on restart.
// Threat model: the provider is the only component that talks to the secret
// store. Failure modes: if the provider is unreachable at boot we fail fast
// (same as a missing env var).

export type SecretProviderKind = "env" | "vault" | "aws-sm";

// Names of the secrets that are rotatable at runtime. Anything not listed here
// is treated as static config and only read once at boot.
export const ROTATABLE_SECRET_NAMES = [
  "JWT_SECRET",
  "API_KEY",
  "SPONSOR_SECRET_KEY",
  "RESEND_API_KEY",
  "AWS_SES_SECRET_ACCESS_KEY",
] as const;

export type RotatableSecretName = (typeof ROTATABLE_SECRET_NAMES)[number];

export interface SecretProvider {
  readonly kind: SecretProviderKind;
  /** Fetch the current value for a secret, or undefined if unset. */
  get(name: string): Promise<string | undefined>;
  /** Fetch all rotatable secrets in one round-trip. */
  getAll(names: readonly string[]): Promise<Record<string, string | undefined>>;
}

// Env provider: reads from process.env. This is the default and preserves the
// existing behaviour for local dev, tests, and any deployment that has not
// opted into a managed store yet.
class EnvSecretProvider implements SecretProvider {
  readonly kind = "env" as const;
  async get(name: string): Promise<string | undefined> {
    return process.env[name];
  }
  async getAll(names: readonly string[]): Promise<Record<string, string | undefined>> {
    const out: Record<string, string | undefined> = {};
    for (const name of names) out[name] = process.env[name];
    return out;
  }
}

// Vault provider: reads KV v2 secrets from a HashiCorp Vault instance. Uses the
// HTTP API directly (no SDK dependency) so this stays a zero-install change.
// VAULT_ADDR + VAULT_TOKEN are themselves bootstrapped from env — they are the
// root of trust and are expected to be short-lived (Vault AppRole / OIDC).
class VaultSecretProvider implements SecretProvider {
  readonly kind = "vault" as const;
  constructor(
    private readonly addr: string,
    private readonly token: string,
    private readonly mount: string,
    private readonly path: string
  ) {}

  private async readAll(): Promise<Record<string, string | undefined>> {
    const url = `${this.addr.replace(/\/$/, "")}/v1/${this.mount}/data/${this.path}`;
    const res = await fetch(url, {
      headers: { "X-Vault-Token": this.token },
    });
    if (!res.ok) {
      throw new Error(`Vault read failed: ${res.status} ${res.statusText}`);
    }
    const body = (await res.json()) as { data?: { data?: Record<string, unknown> } };
    const data = body.data?.data ?? {};
    const out: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(data)) {
      out[k] = typeof v === "string" ? v : v === undefined ? undefined : String(v);
    }
    return out;
  }

  async get(name: string): Promise<string | undefined> {
    return (await this.readAll())[name];
  }
  async getAll(names: readonly string[]): Promise<Record<string, string | undefined>> {
    const all = await this.readAll();
    const out: Record<string, string | undefined> = {};
    for (const name of names) out[name] = all[name];
    return out;
  }
}

// AWS Secrets Manager provider: reads a single JSON secret blob whose keys are
// the secret names. Uses the AWS SDK v3 client that is already a transitive
// dependency of the SES email provider, so no new install is required.
class AwsSecretsManagerProvider implements SecretProvider {
  readonly kind = "aws-sm" as const;
  constructor(
    private readonly region: string,
    private readonly secretId: string
  ) {}

  private async readAll(): Promise<Record<string, string | undefined>> {
    // Lazy import so deployments that use env/Vault never load the AWS SDK.
    const { SecretsManagerClient, GetSecretValueCommand } = await import(
      "@aws-sdk/client-secrets-manager"
    );
    const client = new SecretsManagerClient({ region: this.region });
    const res = await client.send(new GetSecretValueCommand({ SecretId: this.secretId }));
    const raw = res.SecretString;
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(parsed)) {
      out[k] = typeof v === "string" ? v : v === undefined ? undefined : String(v);
    }
    return out;
  }

  async get(name: string): Promise<string | undefined> {
    return (await this.readAll())[name];
  }
  async getAll(names: readonly string[]): Promise<Record<string, string | undefined>> {
    const all = await this.readAll();
    const out: Record<string, string | undefined> = {};
    for (const name of names) out[name] = all[name];
    return out;
  }
}

// Build the provider from env. Kept separate from the zod schema below so the
// provider can be constructed before the full config is validated (the
// provider itself supplies some of the values the schema validates).
export function createSecretProvider(env: NodeJS.ProcessEnv = process.env): SecretProvider {
  const kind = (env.SECRET_PROVIDER ?? "env") as SecretProviderKind;
  switch (kind) {
    case "vault": {
      const addr = env.VAULT_ADDR;
      const token = env.VAULT_TOKEN;
      if (!addr || !token) {
        throw new Error("SECRET_PROVIDER=vault requires VAULT_ADDR and VAULT_TOKEN");
      }
      return new VaultSecretProvider(
        addr,
        token,
        env.VAULT_SECRET_MOUNT ?? "secret",
        env.VAULT_SECRET_PATH ?? "globewallet"
      );
    }
    case "aws-sm": {
      const region = env.AWS_REGION ?? env.AWS_SES_REGION;
      const secretId = env.AWS_SECRETS_MANAGER_SECRET_ID;
      if (!region || !secretId) {
        throw new Error(
          "SECRET_PROVIDER=aws-sm requires AWS_REGION (or AWS_SES_REGION) and AWS_SECRETS_MANAGER_SECRET_ID"
        );
      }
      return new AwsSecretsManagerProvider(region, secretId);
    }
    case "env":
      return new EnvSecretProvider();
    default:
      throw new Error(`Unknown SECRET_PROVIDER "${kind}" (expected env, vault, or aws-sm)`);
  }
}

// In-memory cache of the last known-good rotatable secret values. Reads go
// through here so hot reload is a single atomic swap and a failed reload never
// leaves the app with a half-updated set of secrets.
let secretCache: Record<string, string | undefined> = {};
let secretProvider: SecretProvider = new EnvSecretProvider();

/**
 * Load (or reload) all rotatable secrets from the configured provider.
 *
 * On success the cache is swapped atomically. On failure the previous values
 * are retained and the error is rethrown so callers (boot path or the
 * rotation webhook) can decide whether to fail fast or just log.
 */
export async function reloadSecrets(
  provider: SecretProvider = secretProvider
): Promise<Record<string, string | undefined>> {
  const fresh = await provider.getAll(ROTATABLE_SECRET_NAMES);
  secretCache = { ...fresh };
  secretProvider = provider;
  return secretCache;
}

/** Read a rotatable secret from the cache, falling back to env. */
export function getSecret(name: RotatableSecretName): string | undefined {
  return secretCache[name] ?? process.env[name];
}

/** Exposed for tests and the rotation webhook to inspect the active provider. */
export function getSecretProviderKind(): SecretProviderKind {
  return secretProvider.kind;
}

/**
 * Boot hook (#283): when SECRET_PROVIDER is `vault` or `aws-sm`, fetch the
 * rotatable secrets and write them into process.env (overriding any env
 * value) before config.ts parses it. A no-op for the default `env` provider.
 */
export async function loadSecretsIntoEnv(env: NodeJS.ProcessEnv = process.env): Promise<SecretProviderKind> {
  const provider = createSecretProvider(env);
  if (provider.kind === "env") return provider.kind;
  const values = await reloadSecrets(provider);
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) env[name] = value;
  }
  return provider.kind;
}
