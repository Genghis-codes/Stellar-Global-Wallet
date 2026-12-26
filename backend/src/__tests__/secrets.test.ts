import { createSecretProvider, loadSecretsIntoEnv } from "../secrets";

describe("secret providers (#283)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("defaults to the env provider and leaves process.env alone", async () => {
    const env: NodeJS.ProcessEnv = { JWT_SECRET: "from-env" };
    await expect(loadSecretsIntoEnv(env)).resolves.toBe("env");
    expect(env.JWT_SECRET).toBe("from-env");
  });

  it("rejects an unknown provider and an incomplete vault config", () => {
    expect(() => createSecretProvider({ SECRET_PROVIDER: "nope" })).toThrow(/Unknown SECRET_PROVIDER/);
    expect(() => createSecretProvider({ SECRET_PROVIDER: "vault" })).toThrow(/VAULT_ADDR and VAULT_TOKEN/);
  });

  it("loads rotatable secrets from Vault KV v2 into the env before config parses it", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: { data: { JWT_SECRET: "from-vault", API_KEY: "k", OTHER: "x" } } }), {
        status: 200,
      })
    );
    const env: NodeJS.ProcessEnv = {
      SECRET_PROVIDER: "vault",
      VAULT_ADDR: "https://vault.example/",
      VAULT_TOKEN: "t",
      JWT_SECRET: "stale",
    };
    await expect(loadSecretsIntoEnv(env)).resolves.toBe("vault");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://vault.example/v1/secret/data/globewallet",
      expect.objectContaining({ headers: { "X-Vault-Token": "t" } })
    );
    expect(env.JWT_SECRET).toBe("from-vault");
    expect(env.API_KEY).toBe("k");
    // Only the rotatable secret names are copied.
    expect(env.OTHER).toBeUndefined();
  });

  it("fails boot when the store is unreachable", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(new Response("denied", { status: 403, statusText: "Forbidden" }));
    await expect(
      loadSecretsIntoEnv({ SECRET_PROVIDER: "vault", VAULT_ADDR: "https://v", VAULT_TOKEN: "t" })
    ).rejects.toThrow(/Vault read failed: 403/);
  });
});
