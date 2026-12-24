import request from "supertest";
import { createApp } from "../../src/app";
import { StellarService } from "../../src/services/stellar";
import { GlobeWalletContract } from "../../src/services/contracts/globeWallet";

const LEGACY_ROUTES = [
  "/api/v1/wallet/send",
  "/api/v1/wallet/path-payment-strict-send",
  "/api/v1/wallet/path-payment-strict-receive",
  "/api/v1/wallet/partial-transaction",
  "/api/v1/wallet/keypair",
  "/api/v1/contract/wallet/spend",
];
const BEFORE_SUNSET = Date.parse("2026-12-01T00:00:00.000Z");
const AFTER_SUNSET = Date.parse("2027-01-01T00:00:00.000Z");

describe("legacy secret-key route deprecation headers (#11)", () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(LEGACY_ROUTES)("sets deprecation headers on %s", async (path) => {
    jest.spyOn(Date, "now").mockReturnValue(BEFORE_SUNSET);
    const app = createApp(
      {} as StellarService,
      {} as GlobeWalletContract
    );
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const res = await request(app).post(path).send({}).expect(401);
      expect(res.headers.deprecation).toBe("@1798761600");
      expect(res.headers.sunset).toBe("Fri, 01 Jan 2027 00:00:00 GMT");
      expect(res.headers.link).toBe('</docs/client-signing>; rel="deprecation"');
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each(LEGACY_ROUTES)("refuses %s with 410 once the sunset date has passed", async (path) => {
    jest.spyOn(Date, "now").mockReturnValue(AFTER_SUNSET);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = createApp({} as StellarService, {} as GlobeWalletContract);

    const res = await request(app)
      .post(path)
      .send({ sourceSecretKey: "S".repeat(56) })
      .expect(410);
    expect(res.body.error?.code ?? res.body.code).toBe("ENDPOINT_RETIRED");
    expect(JSON.stringify(res.body)).not.toContain("S".repeat(56));
    expect(res.headers.sunset).toBe("Fri, 01 Jan 2027 00:00:00 GMT");
  });
});
