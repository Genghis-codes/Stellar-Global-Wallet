import { afterEach, describe, expect, it } from "vitest";
import { callHeaders, errorResponse, jsonResponse, mockFetch } from "@/test/fetch";
import { createApiClient } from "./client";
import { CSRF_COOKIE, CSRF_HEADER, CSRF_PATH, csrfHeaders, getCsrfToken, isUnsafeMethod, readCookie, setCsrfToken } from "./csrf";
import { accountApi } from "./endpoints/account";
import { assetsApi } from "./endpoints/assets";
import { authApi } from "./endpoints/auth";
import { configApi } from "./endpoints/config";
import { contractApi } from "./endpoints/contract";
import { devApi } from "./endpoints/dev";
import { devicesApi } from "./endpoints/devices";
import { emailApi } from "./endpoints/email";
import { multisigApi } from "./endpoints/multisig";
import { pendingTxsApi } from "./endpoints/pendingTxs";
import { preferencesApi } from "./endpoints/preferences";
import { priceApi } from "./endpoints/price";
import { resolveApi } from "./endpoints/resolve";
import { transactionsApi } from "./endpoints/transactions";
import { walletApi } from "./endpoints/wallet";
import { MemoryTokenStore } from "./tokens";

const BASE = "http://api.test";
const G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const G2 = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const HASH = "a".repeat(64);
const WASM = "b".repeat(64);

function setCookie(value: string) {
  document.cookie = value;
}

afterEach(() => {
  setCsrfToken(null);
  setCookie(`${CSRF_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`);
});

describe("csrf helpers", () => {
  it.each([
    ["GET", false],
    ["get", false],
    ["HEAD", false],
    ["options", false],
    ["POST", true],
    ["post", true],
    ["PUT", true],
    ["PATCH", true],
    ["DELETE", true],
  ])("classifies %s as unsafe=%s", (method, expected) => {
    expect(isUnsafeMethod(method)).toBe(expected);
  });

  it("reads and decodes cookies", () => {
    expect(readCookie(CSRF_COOKIE, `a=1; ${CSRF_COOKIE}=t%20k; b=2`)).toBe("t k");
    expect(readCookie(CSRF_COOKIE, `${CSRF_COOKIE}=value=with=equals`)).toBe("value=with=equals");
    expect(readCookie(CSRF_COOKIE, "a=1")).toBeNull();
    expect(readCookie(CSRF_COOKIE, `${CSRF_COOKIE}=%E0%A4%A`)).toBeNull();
  });

  it("prefers the cookie over the remembered token and returns empty headers when missing", () => {
    expect(getCsrfToken()).toBeNull();
    expect(csrfHeaders()).toEqual({});

    setCsrfToken("memory");
    expect(getCsrfToken()).toBe("memory");
    expect(csrfHeaders()).toEqual({ [CSRF_HEADER]: "memory" });

    setCookie(`${CSRF_COOKIE}=cookie; path=/`);
    expect(getCsrfToken()).toBe("cookie");
    expect(csrfHeaders()).toEqual({ [CSRF_HEADER]: "cookie" });
  });
});

describe("client CSRF interceptor", () => {
  it("attaches X-CSRF-Token to all unsafe methods and omits it on safe methods", async () => {
    setCookie(`${CSRF_COOKIE}=tok; path=/`);
    const fetch = mockFetch(
      jsonResponse({}),
      jsonResponse({}),
      jsonResponse({}),
      jsonResponse({}),
      jsonResponse({}),
      jsonResponse({}),
      jsonResponse({}),
    );
    const client = createApiClient({ baseUrl: BASE, fetch });

    await client.request("/get", { method: "GET" });
    await client.request("/head", { method: "HEAD" as "GET" });
    await client.request("/options", { method: "OPTIONS" as "GET" });
    await client.post("/post", { a: 1 });
    await client.put("/put", { a: 1 });
    await client.request("/patch", { method: "PATCH", body: { a: 1 } });
    await client.delete("/delete");

    for (const safeIdx of [0, 1, 2]) {
      expect(callHeaders(fetch, safeIdx)[CSRF_HEADER]).toBeUndefined();
      expect(fetch.mock.calls[safeIdx]![1]?.credentials).toBe("include");
    }
    for (const unsafeIdx of [3, 4, 5, 6]) {
      expect(callHeaders(fetch, unsafeIdx)[CSRF_HEADER]).toBe("tok");
      expect(fetch.mock.calls[unsafeIdx]![1]?.credentials).toBe("include");
    }
  });

  it("omits X-CSRF-Token when no token is known", async () => {
    const fetch = mockFetch(jsonResponse({}));
    const client = createApiClient({ baseUrl: BASE, fetch });
    await client.post("/a", {});
    expect(callHeaders(fetch, 0)[CSRF_HEADER]).toBeUndefined();
  });

  it("overrides caller-supplied X-CSRF-Token with the active token", async () => {
    setCookie(`${CSRF_COOKIE}=active-tok; path=/`);
    const fetch = mockFetch(jsonResponse({}));
    const client = createApiClient({ baseUrl: BASE, fetch });
    await client.post("/a", {}, { headers: { [CSRF_HEADER]: "stale-caller-tok" } });
    expect(callHeaders(fetch, 0)[CSRF_HEADER]).toBe("active-tok");
  });

  it("fetches and remembers a token from /auth/csrf only when missing", async () => {
    const fetch = mockFetch(jsonResponse({ csrfToken: "fresh" }), jsonResponse({}), jsonResponse({}));
    const client = createApiClient({ baseUrl: BASE, fetch });

    await expect(client.ensureCsrfToken()).resolves.toBe("fresh");
    expect(fetch.mock.calls[0]![0]).toBe(`${BASE}${CSRF_PATH}`);
    expect(callHeaders(fetch, 0).Authorization).toBeUndefined();
    expect(fetch.mock.calls[0]![1]?.credentials).toBe("include");

    // Second call uses the remembered token without hitting /auth/csrf again.
    await expect(client.ensureCsrfToken()).resolves.toBe("fresh");
    expect(fetch).toHaveBeenCalledTimes(1);

    await client.post("/c");
    expect(callHeaders(fetch, 1)[CSRF_HEADER]).toBe("fresh");
  });

  it("keeps attaching X-CSRF-Token on refresh POST and retried mutations after TOKEN_EXPIRED", async () => {
    setCsrfToken("csrf-refresh");
    const tokens = new MemoryTokenStore();
    tokens.set({ accessToken: "old-acc", refreshToken: "old-ref" });
    const fetch = mockFetch(
      errorResponse(401, "TOKEN_EXPIRED", "Expired"),
      jsonResponse({ accessToken: "new-acc", refreshToken: "new-ref" }),
      jsonResponse({ ok: true }),
    );
    const client = createApiClient({ baseUrl: BASE, fetch, tokens });

    await expect(client.post("/api/v1/me/email", { email: "a@b.co" })).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(callHeaders(fetch, 0)[CSRF_HEADER]).toBe("csrf-refresh");
    expect(fetch.mock.calls[1]![0]).toBe(`${BASE}/api/v1/auth/refresh`);
    expect(callHeaders(fetch, 1)[CSRF_HEADER]).toBe("csrf-refresh");
    expect(callHeaders(fetch, 2)[CSRF_HEADER]).toBe("csrf-refresh");
    expect(callHeaders(fetch, 2).Authorization).toBe("Bearer new-acc");
  });
});

describe("mutating endpoint CSRF coverage", () => {
  it("exercises every endpoint module and asserts every mutation sends X-CSRF-Token", async () => {
    setCsrfToken("endpoint-csrf-token");

    const calls: Array<{ method: string; url: string; csrf: string | undefined; credentials: RequestCredentials | undefined }> = [];
    const mockFetchFn: typeof globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        method: (init?.method ?? "GET").toUpperCase(),
        url: String(input),
        csrf: headers.get(CSRF_HEADER) ?? undefined,
        credentials: init?.credentials,
      });
      return jsonResponse({
        csrfToken: "endpoint-csrf-token",
        flags: {},
        pendingUpgrade: null,
        change: null,
        assets: [],
        allowances: [],
        guardians: [],
        devices: [],
        device: {},
        items: [],
        preferences: {},
        prices: [],
        transactions: [],
        paths: [],
      });
    };

    const client = createApiClient({ baseUrl: BASE, fetch: mockFetchFn });
    const modules = {
      account: accountApi(client),
      assets: assetsApi(client),
      auth: authApi(client),
      config: configApi(client),
      contract: contractApi(client),
      dev: devApi(client),
      devices: devicesApi(client),
      email: emailApi(client),
      multisig: multisigApi(client),
      pendingTxs: pendingTxsApi(client),
      preferences: preferencesApi(client),
      price: priceApi(client),
      resolve: resolveApi(client),
      transactions: transactionsApi(client),
      wallet: walletApi(client),
    };

    const invocations: Array<{ name: string; run: () => Promise<unknown>; mutating: boolean }> = [
      // account
      { name: "account.get", mutating: false, run: () => modules.account.get(G) },
      { name: "account.balances", mutating: false, run: () => modules.account.balances(G) },
      { name: "account.reserves", mutating: false, run: () => modules.account.reserves(G) },
      { name: "account.signers", mutating: false, run: () => modules.account.signers(G) },
      { name: "account.transactions", mutating: false, run: () => modules.account.transactions(G) },
      { name: "account.payments", mutating: false, run: () => modules.account.payments(G) },
      { name: "account.activity", mutating: false, run: () => modules.account.activity(G) },
      { name: "account.claimableBalances", mutating: false, run: () => modules.account.claimableBalances(G) },
      { name: "account.exportCsv", mutating: false, run: () => modules.account.exportCsv(G) },
      { name: "account.muxed", mutating: true, run: () => modules.account.muxed(G, "42") },
      { name: "account.buildClaim", mutating: true, run: () => modules.account.buildClaim(G, "00".repeat(36)) },
      { name: "account.buildReclaim", mutating: true, run: () => modules.account.buildReclaim(G, "00".repeat(36)) },
      { name: "account.closeDryRun", mutating: true, run: () => modules.account.closeDryRun(G, G2) },
      { name: "account.buildClose", mutating: true, run: () => modules.account.buildClose(G, G2) },
      // assets
      { name: "assets.verified", mutating: false, run: () => modules.assets.verified() },
      { name: "assets.search", mutating: false, run: () => modules.assets.search({ code: "USDC" }) },
      { name: "assets.metadata", mutating: false, run: () => modules.assets.metadata("USDC", G) },
      // auth
      { name: "auth.getChallenge", mutating: false, run: () => modules.auth.getChallenge(G) },
      { name: "auth.submitChallenge", mutating: true, run: () => modules.auth.submitChallenge("AAAA") },
      { name: "auth.refresh", mutating: true, run: () => modules.auth.refresh("ref") },
      { name: "auth.logout", mutating: true, run: () => modules.auth.logout("ref") },
      { name: "auth.ensureCsrfToken", mutating: false, run: () => modules.auth.ensureCsrfToken() },
      // config
      { name: "config.get", mutating: false, run: () => modules.config.get() },
      { name: "config.networkInfo", mutating: false, run: () => modules.config.networkInfo() },
      { name: "config.fees", mutating: false, run: () => modules.config.fees() },
      { name: "config.flags", mutating: false, run: () => modules.config.flags() },
      { name: "config.health", mutating: false, run: () => modules.config.health() },
      { name: "config.healthDetails", mutating: false, run: () => modules.config.healthDetails() },
      // contract
      { name: "contract.status", mutating: false, run: () => modules.contract.status() },
      { name: "contract.admin", mutating: false, run: () => modules.contract.admin() },
      { name: "contract.pendingUpgrade", mutating: false, run: () => modules.contract.pendingUpgrade() },
      { name: "contract.pendingGuardianChange", mutating: false, run: () => modules.contract.pendingGuardianChange() },
      { name: "contract.assets", mutating: false, run: () => modules.contract.assets(G) },
      { name: "contract.spendAllowances", mutating: false, run: () => modules.contract.spendAllowances(G) },
      { name: "contract.spendAllowance", mutating: false, run: () => modules.contract.spendAllowance(G, "USDC") },
      { name: "contract.pendingSpendLimit", mutating: false, run: () => modules.contract.pendingSpendLimit(G, "USDC") },
      { name: "contract.guardians", mutating: false, run: () => modules.contract.guardians() },
      { name: "contract.recovery", mutating: false, run: () => modules.contract.recovery() },
      { name: "contract.buildAddAsset", mutating: true, run: () => modules.contract.buildAddAsset(G, { code: "XLM", issuer: null }) },
      { name: "contract.buildRemoveAsset", mutating: true, run: () => modules.contract.buildRemoveAsset(G, "USDC") },
      { name: "contract.buildSetSpendLimit", mutating: true, run: () => modules.contract.buildSetSpendLimit(G, "USDC", "10") },
      { name: "contract.buildCancelSpendLimit", mutating: true, run: () => modules.contract.buildCancelSpendLimit(G, G, "USDC") },
      { name: "contract.buildAddGuardian", mutating: true, run: () => modules.contract.buildAddGuardian(G, G2) },
      { name: "contract.buildRemoveGuardian", mutating: true, run: () => modules.contract.buildRemoveGuardian(G, G2) },
      { name: "contract.buildApplyGuardianChange", mutating: true, run: () => modules.contract.buildApplyGuardianChange(G) },
      { name: "contract.buildCancelGuardianChange", mutating: true, run: () => modules.contract.buildCancelGuardianChange(G) },
      { name: "contract.buildSetRecoveryConfig", mutating: true, run: () => modules.contract.buildSetRecoveryConfig(G, 1, 10) },
      { name: "contract.buildProposeUpgrade", mutating: true, run: () => modules.contract.buildProposeUpgrade(G, WASM, 10) },
      { name: "contract.buildExecuteUpgrade", mutating: true, run: () => modules.contract.buildExecuteUpgrade(G, WASM) },
      { name: "contract.buildInitiateRecovery", mutating: true, run: () => modules.contract.buildInitiateRecovery(G, G2) },
      { name: "contract.buildApproveRecovery", mutating: true, run: () => modules.contract.buildApproveRecovery(G) },
      { name: "contract.buildRevokeRecoveryApproval", mutating: true, run: () => modules.contract.buildRevokeRecoveryApproval(G) },
      { name: "contract.buildExecuteRecovery", mutating: true, run: () => modules.contract.buildExecuteRecovery(G) },
      { name: "contract.buildCancelRecovery", mutating: true, run: () => modules.contract.buildCancelRecovery(G) },
      { name: "contract.buildProposeAdmin", mutating: true, run: () => modules.contract.buildProposeAdmin(G, G2) },
      { name: "contract.buildAcceptAdmin", mutating: true, run: () => modules.contract.buildAcceptAdmin(G2) },
      { name: "contract.buildCancelAdminTransfer", mutating: true, run: () => modules.contract.buildCancelAdminTransfer(G) },
      { name: "contract.submit", mutating: true, run: () => modules.contract.submit("AAAA") },
      // dev
      { name: "dev.fund", mutating: true, run: () => modules.dev.fund(G) },
      // devices
      { name: "devices.list", mutating: false, run: () => modules.devices.list() },
      { name: "devices.register", mutating: true, run: () => modules.devices.register({ platform: "web", token: "{}" }) },
      { name: "devices.remove", mutating: true, run: () => modules.devices.remove("dev-1") },
      // email
      { name: "email.get", mutating: false, run: () => modules.email.get() },
      { name: "email.submit", mutating: true, run: () => modules.email.submit("a@b.co") },
      { name: "email.verify", mutating: true, run: () => modules.email.verify("tok") },
      // multisig
      { name: "multisig.thresholds", mutating: false, run: () => modules.multisig.thresholds(G) },
      { name: "multisig.buildSetOptions", mutating: true, run: () => modules.multisig.buildSetOptions({ sourcePublicKey: G }) },
      { name: "multisig.submit", mutating: true, run: () => modules.multisig.submit("AAAA") },
      // pendingTxs
      { name: "pendingTxs.list", mutating: false, run: () => modules.pendingTxs.list(G) },
      { name: "pendingTxs.get", mutating: false, run: () => modules.pendingTxs.get("ptx-1") },
      { name: "pendingTxs.create", mutating: true, run: () => modules.pendingTxs.create("AAAA") },
      { name: "pendingTxs.addSignatures", mutating: true, run: () => modules.pendingTxs.addSignatures("ptx-1", "AAAA") },
      { name: "pendingTxs.submit", mutating: true, run: () => modules.pendingTxs.submit("ptx-1") },
      { name: "pendingTxs.cancel", mutating: true, run: () => modules.pendingTxs.cancel("ptx-1") },
      // preferences
      { name: "preferences.get", mutating: false, run: () => modules.preferences.get() },
      { name: "preferences.update", mutating: true, run: () => modules.preferences.update({ currency: "EUR" }) },
      // price
      { name: "price.many", mutating: false, run: () => modules.price.many(["XLM"]) },
      { name: "price.one", mutating: false, run: () => modules.price.one("XLM") },
      { name: "price.history", mutating: false, run: () => modules.price.history("XLM") },
      // resolve
      { name: "resolve.resolve", mutating: false, run: () => modules.resolve.resolve(G) },
      // transactions
      { name: "transactions.get", mutating: false, run: () => modules.transactions.get(HASH) },
      { name: "transactions.status", mutating: false, run: () => modules.transactions.status(HASH) },
      { name: "transactions.accountStatuses", mutating: false, run: () => modules.transactions.accountStatuses(G) },
      // wallet
      { name: "wallet.buildSend", mutating: true, run: () => modules.wallet.buildSend({ sourcePublicKey: G, destinationPublicKey: G2, amount: "1" }) },
      {
        name: "wallet.buildStrictSend",
        mutating: true,
        run: () =>
          modules.wallet.buildStrictSend({
            sourcePublicKey: G,
            destinationPublicKey: G2,
            destAsset: `USDC:${G2}`,
            sendAmount: "1",
            quotedDestAmount: "1",
          }),
      },
      {
        name: "wallet.buildStrictReceive",
        mutating: true,
        run: () =>
          modules.wallet.buildStrictReceive({
            sourcePublicKey: G,
            destinationPublicKey: G2,
            destAsset: `USDC:${G2}`,
            destAmount: "1",
            quotedSendAmount: "1",
          }),
      },
      { name: "wallet.precheck", mutating: true, run: () => modules.wallet.precheck({ sourcePublicKey: G, destinationPublicKey: G2, amount: "1" }) },
      { name: "wallet.strictSendPaths", mutating: true, run: () => modules.wallet.strictSendPaths({ sourceAmount: "1", destinationAsset: `USDC:${G2}` }) },
      { name: "wallet.strictReceivePaths", mutating: true, run: () => modules.wallet.strictReceivePaths({ destinationAmount: "1", destinationAsset: `USDC:${G2}` }) },
      { name: "wallet.createPaymentRequest", mutating: true, run: () => modules.wallet.createPaymentRequest({ destination: G }) },
      { name: "wallet.parsePaymentRequest", mutating: true, run: () => modules.wallet.parsePaymentRequest(`web+stellar:pay?destination=${G}`) },
      { name: "wallet.sponsorFee", mutating: true, run: () => modules.wallet.sponsorFee(G, "AAAA") },
      { name: "wallet.buildTrustline", mutating: true, run: () => modules.wallet.buildTrustline({ account: G, asset: { code: "USDC", issuer: G2 } }) },
      { name: "wallet.submit", mutating: true, run: () => modules.wallet.submit("AAAA") },
    ];

    // Guard against newly added endpoint methods missing from this test manifest.
    const actualNames = Object.entries(modules)
      .flatMap(([group, mod]) => Object.keys(mod).map((fn) => `${group}.${fn}`))
      .sort();
    const testedNames = invocations.map((entry) => entry.name).sort();
    expect(testedNames).toEqual(actualNames);

    for (const entry of invocations) {
      const before = calls.length;
      await entry.run();
      if (entry.name === "auth.ensureCsrfToken") {
        // Token already known in memory, so no HTTP request is sent.
        expect(calls.length, entry.name).toBe(before);
        continue;
      }
      const recorded = calls[before];
      expect(recorded, entry.name).toBeDefined();
      expect(recorded?.credentials, entry.name).toBe("include");
      if (entry.mutating) {
        expect(isUnsafeMethod(recorded!.method), `${entry.name} method`).toBe(true);
        expect(recorded?.csrf, `${entry.name} CSRF header`).toBe("endpoint-csrf-token");
      } else {
        expect(isUnsafeMethod(recorded!.method), `${entry.name} method`).toBe(false);
        expect(recorded?.csrf, `${entry.name} CSRF header`).toBeUndefined();
      }
    }
  });
});
