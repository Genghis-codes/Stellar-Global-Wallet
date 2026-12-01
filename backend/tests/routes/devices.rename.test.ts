import request from "supertest";
import { generateAccessToken } from "../../src/utils/jwt";

const renameDevice = jest.fn();
const upsertDevice = jest.fn();
jest.mock("../../src/db", () => ({
  withAccountContext: async (_a: string, fn: (tx: unknown) => unknown) => fn({}),
}));
jest.mock("../../src/services/deviceRegistry", () => ({
  renameDevice: (...args: unknown[]) => renameDevice(...args),
  upsertDevice: (...args: unknown[]) => upsertDevice(...args),
  deleteDevice: jest.fn(),
  listDevices: jest.fn(),
  deviceToResponse: (d: unknown) => d,
}));

import { devicesRouter } from "../../src/routes/devices";
import { appWithRouter } from "../helpers/routerApp";

const account = "G".padEnd(56, "A");
const auth = { Authorization: `Bearer ${generateAccessToken(account)}` };
const app = appWithRouter("/api/v1/me/devices", devicesRouter);

describe("device names", () => {
  beforeEach(() => jest.clearAllMocks());

  it("renames the caller's device (trimmed)", async () => {
    renameDevice.mockResolvedValue({ id: "7", name: "Ada's phone" });
    const res = await request(app).patch("/api/v1/me/devices/7").set(auth).send({ name: "  Ada's phone " }).expect(200);
    expect(res.body.device.name).toBe("Ada's phone");
    expect(renameDevice).toHaveBeenCalledWith(account, "7", "Ada's phone", {});
  });

  it("clears the name with null", async () => {
    renameDevice.mockResolvedValue({ id: "7", name: null });
    await request(app).patch("/api/v1/me/devices/7").set(auth).send({ name: null }).expect(200);
    expect(renameDevice).toHaveBeenCalledWith(account, "7", null, {});
  });

  it("404s for a device the caller does not own", async () => {
    renameDevice.mockResolvedValue(null);
    const res = await request(app).patch("/api/v1/me/devices/9").set(auth).send({ name: "x" }).expect(404);
    expect(res.body.error.code).toBe("DEVICE_NOT_FOUND");
  });

  it.each([[{}], [{ name: "" }], [{ name: "x".repeat(65) }], [{ name: "bad\nname" }], [{ name: 5 }]])(
    "rejects an invalid name %j",
    async (payload) => {
      await request(app).patch("/api/v1/me/devices/7").set(auth).send(payload).expect(400);
      expect(renameDevice).not.toHaveBeenCalled();
    }
  );

  it("accepts a name when registering", async () => {
    upsertDevice.mockResolvedValue({ id: "1", name: "Laptop" });
    await request(app)
      .post("/api/v1/me/devices")
      .set(auth)
      .send({ platform: "expo", token: "ExponentPushToken[abc]", name: "Laptop" })
      .expect(201);
    expect(upsertDevice).toHaveBeenCalledWith(account, "expo", "ExponentPushToken[abc]", "en", {}, "Laptop");
  });
});
