process.env.PORT = "4001";
process.env.HORIZON_URL = "https://horizon-testnet.stellar.org";
process.env.NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
process.env.CORS_ORIGIN = "http://localhost:3000";
// TEST_DATABASE_URL points the live-Postgres suites (tests/db) at a real database.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgresql://user:password@localhost:5432/globewallet";
process.env.REDIS_URL = "redis://localhost:6379";
process.env.JWT_SECRET = "test-secret-that-is-long-enough-for-hs256";
process.env.API_KEY = "test-api-key";
