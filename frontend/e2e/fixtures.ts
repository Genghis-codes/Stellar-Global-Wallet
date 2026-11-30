import { test as base, type Page, type Route } from "@playwright/test";

/** Must match NEXT_PUBLIC_API_URL used for the build (CI and the default are http://localhost:4000). */
export const API = process.env.E2E_API_URL ?? "http://localhost:4000";
export const ACCOUNT = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

const reserves = {
  reserves: {
    baseReserve: "0.5",
    subentryCount: 0,
    numSponsoring: 0,
    numSponsored: 0,
    minimumBalance: "1",
    sellingLiabilities: "0",
    spendable: "99",
  },
  balances: [{ asset_type: "native", balance: "100.0000000", spendable: "99" }],
};

const flags = { multisig: false, feeBump: false, pathPayments: false, recovery: false, priceOracle: false };

/** Canned answers for the API routes the signed-in shell touches. Unknown routes get an empty 200. */
function respond(route: Route) {
  const url = new URL(route.request().url());
  const path = url.pathname;
  const json = (body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  if (path === "/api/v1/flags") return json({ flags });
  if (path === "/api/v1/me/preferences") return json({ preferences: { language: "en", currency: "USD" } });
  if (path === "/api/v1/me/email") return json({ email: null, verified: false });
  if (path === "/api/v1/me/devices") return json({ devices: [] });
  if (path.endsWith("/reserves")) return json(reserves);
  // Cursor-paged account lists: an empty first page.
  if (/\/account\/[^/]+\/(payments|transactions|claimable-balances)$/.test(path))
    return json({ items: [], nextCursor: null, hasMore: false });
  if (/\/account\/[^/]+\/activity$/.test(path)) return json({ items: [], hasMore: false });
  if (path === "/api/v1/network/info")
    return json({
      network: "testnet",
      networkPassphrase: "Test SDF Network ; September 2015",
      sorobanNetworkPassphrase: "Test SDF Network ; September 2015",
      horizonUrl: "https://horizon-testnet.stellar.org",
      sorobanRpcUrl: "https://soroban-testnet.stellar.org",
    });
  if (path === "/api/v1/health/details") {
    const ok = { ok: true, latencyMs: 5 };
    return json({ status: "ok", checks: { horizon: ok, rpc: ok, postgres: ok, redis: ok } });
  }
  return json({});
}

/** Intercept every backend call so the tests never need a live API. */
export async function mockApi(page: Page) {
  await page.route(`${API}/**`, respond);
}

/** Start the page with a stored session, as if SEP-10 sign-in had completed. */
export async function signIn(page: Page) {
  await page.addInitScript(
    ([account]) => {
      window.sessionStorage.setItem(
        "gw.session",
        JSON.stringify({ accessToken: "e2e-access", refreshToken: "e2e-refresh", account }),
      );
    },
    [ACCOUNT],
  );
}

export const test = base.extend<{ mockedApi: void }>({
  mockedApi: [
    async ({ page }, use) => {
      await mockApi(page);
      await use();
    },
    { auto: true },
  ],
});

export { expect } from "@playwright/test";
