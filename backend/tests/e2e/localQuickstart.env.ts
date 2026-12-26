// Runs after the unit-test setup files and before the suite imports
// src/config.ts, which parses process.env once at import time. The suite's
// own beforeAll assignments come too late for config-bound values (SEP-10
// signing key, network passphrase, Horizon/RPC URLs), so set them here.
import fs from "fs";
import path from "path";
import { Keypair } from "@stellar/stellar-sdk";

if (process.env.E2E_LOCAL === "1") {
  const manifestPath =
    process.env.E2E_LOCAL_MANIFEST ??
    path.resolve(__dirname, "../../../contract/deployments/local.json");
  const manifest = fs.existsSync(manifestPath)
    ? (JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        horizonUrl?: string;
        rpcUrl?: string;
        networkPassphrase?: string;
        contracts?: Record<string, string>;
      })
    : {};

  const horizonUrl =
    process.env.E2E_LOCAL_HORIZON_URL ?? manifest.horizonUrl ?? "http://localhost:8000";
  const rpcUrl = process.env.E2E_LOCAL_RPC_URL ?? manifest.rpcUrl;
  const passphrase =
    process.env.E2E_LOCAL_NETWORK_PASSPHRASE ?? manifest.networkPassphrase;

  process.env.HORIZON_URL = horizonUrl;
  if (rpcUrl) process.env.SOROBAN_RPC_URL = rpcUrl;
  if (passphrase) {
    process.env.NETWORK_PASSPHRASE = passphrase;
    process.env.SOROBAN_NETWORK_PASSPHRASE = passphrase;
  }
  const contractId = manifest.contracts?.["globe-wallet"];
  if (contractId) process.env.GLOBE_WALLET_CONTRACT_ID = contractId;
  process.env.SEP10_SIGNING_SECRET ??= Keypair.random().secret();
}
