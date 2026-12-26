import "dotenv/config";
import { loadSecretsIntoEnv } from "./secrets";

// #283 — pull secrets from the configured provider (Vault / AWS Secrets
// Manager) into process.env before any module parses it, then boot.
loadSecretsIntoEnv()
  .then((kind) => {
    if (kind !== "env") console.log(`[secrets] loaded rotatable secrets from ${kind}`);
    return import("./server");
  })
  .catch((err) => {
    console.error("Failed to load secrets", (err as Error).message);
    process.exit(1);
  });
