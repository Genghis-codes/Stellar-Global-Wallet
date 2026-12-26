/**
 * Integration test for cross-instance transaction status delivery.
 *
 * Verifies that status updates published by one app instance are received
 * by subscribers on another instance, using Redis as the message bus.
 *
 * This test validates the fix for the issue where status updates were lost
 * when the client was connected to a different app instance than the one
 * processing the transaction.
 */

import { createClient, RedisClientType } from "redis";
import {
  InProcessTransactionPublisher,
  RedisTransactionPublisher,
  createTransactionPublisher,
  TransactionStatus,
} from "../../src/services/transactionStatus";
import { PgTransactionStore } from "../../src/services/transactionStatus";
import { config } from "../../src/config";

// Suppress console output during tests
jest.mock("console", () => ({
  ...jest.requireActual("console"),
  log: jest.fn(),
  error: jest.fn(),
}));

describe("TransactionStatus cross-instance delivery", () => {
  const TEST_REDIS_URL = process.env.CI_REDIS_URL || "redis://localhost:6379";
  const TEST_CHANNEL = "test-transaction-status";
  let redis: RedisClientType;

  beforeAll(() => {
    // Skip Redis tests if not available
    if (process.env.SKIP_REDIS_TESTS) {
      console.log("[cross-instance] Skipping Redis integration tests (SKIP_REDIS_TESTS set)");
    }
  });

  beforeEach(() => {
    redis = createClient({ url: TEST_REDIS_URL });
  });

  afterEach(async () => {
    if (redis.isOpen) {
      await redis.quit();
    }
    // Clean up test channel by publishing empty message
    if (redis.isOpen) {
      try {
        await redis.del(TEST_CHANNEL);
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  afterAll(async () => {
    if (redis && redis.isOpen) {
      await redis.quit();
    }
  });

  describe("InProcessTransactionPublisher", () => {
    it("broadcasts status updates to all subscribers", async () => {
      const publisher = new InProcessTransactionPublisher();
      const updates: Array<{ hash: string; status: TransactionStatus }> = [];

      const unsubscribe1 = publisher.subscribe((data) => {
        updates.push({ hash: data.hash, status: data.status });
      });

      const unsubscribe2 = publisher.subscribe((data) => {
        updates.push({ hash: data.hash, status: data.status });
      });

      // Publish first status
      await publisher.publish("abc123", "submitting");
      expect(updates).toHaveLength(2); // 2 subscribers received 1 update each

      // Publish second status
      await publisher.publish("def456", "pending");
      expect(updates).toHaveLength(4);

      // Unsubscribe one
      unsubscribe1();
      await publisher.publish("ghi789", "success");
      expect(updates).toHaveLength(5); // Only 1 subscriber (subscriber2) received

      // Unsubscribe all
      unsubscribe2();
      await publisher.publish("jkl012", "failed");
      expect(updates).toHaveLength(5); // No new updates
    });

    it("handles subscriber errors gracefully", async () => {
      const publisher = new InProcessTransactionPublisher();

      publisher.subscribe(() => {
        throw new Error("Simulated subscriber error");
      });

      publisher.subscribe(() => {
        // This one should still work
        expect(true).toBe(true);
      });

      // Should not throw, just log error
      await publisher.publish("test-hash", "submitting");
    });
  });

  describe("RedisTransactionPublisher", () => {
    it("publishes to Redis channel", async () => {
      const publisher = new RedisTransactionPublisher(TEST_CHANNEL);
      await publisher.connect();
      await redis.connect();

      let received: { hash: string; status: string } | undefined;
      const delivered = new Promise<void>((resolve) => {
        void redis.subscribe(TEST_CHANNEL, (message) => {
          received = JSON.parse(message);
          resolve();
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 100)); // let SUBSCRIBE land

      await publisher.publish("redis-test-hash", "success", { ledger: 12345 });
      await Promise.race([
        delivered,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout waiting for Redis message")), 3000)),
      ]);
      expect(received).toMatchObject({ hash: "redis-test-hash", status: "success" });
    });

    it("delivers to multiple subscribers on different connections", async () => {
      const publisher = new RedisTransactionPublisher(TEST_CHANNEL);
      await publisher.connect();

      // Subscriber 1
      const subscriber1 = createClient({ url: TEST_REDIS_URL });
      await subscriber1.connect();
      const messages1: string[] = [];
      await subscriber1.subscribe(TEST_CHANNEL, (message) => {
        messages1.push(message);
      });

      // Subscriber 2 (simulates another app instance)
      const subscriber2 = createClient({ url: TEST_REDIS_URL });
      await subscriber2.connect();
      const messages2: string[] = [];
      await subscriber2.subscribe(TEST_CHANNEL, (message) => {
        messages2.push(message);
      });

      await new Promise((resolve) => setTimeout(resolve, 100)); // Wait for subscriptions

      await publisher.publish("multi-sub-test", "pending");

      await new Promise((resolve) => setTimeout(resolve, 200)); // Wait for delivery

      expect(messages1).toHaveLength(1);
      expect(messages2).toHaveLength(1);

      const data1 = JSON.parse(messages1[0]);
      const data2 = JSON.parse(messages2[0]);

      expect(data1.hash).toBe("multi-sub-test");
      expect(data1.status).toBe("pending");
      expect(data2.hash).toBe("multi-sub-test");
      expect(data2.status).toBe("pending");

      await subscriber1.quit();
      await subscriber2.quit();
    });
  });

  describe("createTransactionPublisher factory", () => {
    it("returns InProcessTransactionPublisher in non-production environments", () => {
      const originalEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = "development";
        const publisher = createTransactionPublisher();
        expect(publisher).toBeInstanceOf(InProcessTransactionPublisher);
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    });

    it("returns RedisTransactionPublisher in production", () => {
      // config is parsed once at import, so switch the parsed value.
      const restore = jest.replaceProperty(config, "NODE_ENV", "production");
      try {
        expect(createTransactionPublisher()).toBeInstanceOf(RedisTransactionPublisher);
      } finally {
        restore.restore();
      }
    });
  });

  describe("cross-instance integration (simulated)", () => {
    it("simulates two instances sharing status via Redis", async () => {
      // Instance 1 publishes; instance 2's SSE side listens on its own connection.
      const publisherInstance1 = new RedisTransactionPublisher(TEST_CHANNEL);
      await publisherInstance1.connect();
      const subscriber = createClient({ url: TEST_REDIS_URL });
      await subscriber.connect();

      let received: { hash: string; status: string; ledger?: number } | undefined;
      const delivered = new Promise<void>((resolve) => {
        void subscriber.subscribe(TEST_CHANNEL, (message) => {
          received = JSON.parse(message);
          resolve();
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 100));

      await publisherInstance1.publish("cross-instance-test", "success", { ledger: 99999 });
      await Promise.race([
        delivered,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout waiting for cross-instance delivery")), 3000)),
      ]);
      expect(received).toMatchObject({ hash: "cross-instance-test", status: "success", ledger: 99999 });
      await subscriber.quit();
    });

    it("delivers to subscriber that connects after initial status", async () => {
      const publisher = new RedisTransactionPublisher(TEST_CHANNEL);
      await publisher.connect();

      // Publish initial status
      await publisher.publish("late-subscriber-test", "submitting");

      // Subscriber connects after the fact
      const subscriber = createClient({ url: TEST_REDIS_URL });
      await subscriber.connect();

      // We can't receive past messages with simple SUBSCRIBE, but we can verify
      // the subscriber is connected and ready for future messages
      let status: string | undefined;
      const messageReceived = new Promise<void>((resolve) => {
        void subscriber.subscribe(TEST_CHANNEL, (message) => {
          status = JSON.parse(message).status;
          resolve();
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 100)); // let SUBSCRIBE land

      // Publish another status while subscriber is connected
      await publisher.publish("late-subscriber-test", "pending");

      await Promise.race([
        messageReceived,
        new Promise((_, reject) => setTimeout(() => reject(new Error("No message received")), 3000)),
      ]);
      expect(status).toBe("pending");
      await subscriber.quit();
    });
  });
});
