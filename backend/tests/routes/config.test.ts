import request from "supertest";
import { createApp } from "../../src/app";
import { StellarService } from "../../src/services/stellar";
import { GlobeWalletContract } from "../../src/services/contracts/globeWallet";

describe("GET /config and GET /api/v1/config (issue #84)", () => {
  const stellar = {} as unknown as StellarService;
  const globeWallet = {} as unknown as GlobeWalletContract;
  const app = createApp(stellar, globeWallet);

  it("reads contract deployment information from manifest on /config", async () => {
    const res = await request(app).get("/config").expect(200);

    expect(res.body).toHaveProperty("network");
    expect(res.body).toHaveProperty("networkPassphrase");
    expect(res.body).toHaveProperty("horizonUrl");
    expect(res.body).toHaveProperty("sorobanRpcUrl");
    expect(res.body).toHaveProperty("contracts");
    expect(res.body.contracts).toHaveProperty("globeWallet");
    expect(res.body.contracts).toHaveProperty("tokenWrapper");
    // Contract ids come from the environment (GLOBE_WALLET_CONTRACT_ID), not
    // from the deployment manifest.
    expect(res.body.contracts.globeWallet.contractId).toBe(process.env.GLOBE_WALLET_CONTRACT_ID);
  });

  it("reads contract deployment information on /api/v1/config as well", async () => {
    const res = await request(app).get("/api/v1/config").expect(200);

    expect(res.body.network).toBe("testnet");
    expect(res.body.contracts.globeWallet).toBeTruthy();
  });
});
