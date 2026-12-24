import "dotenv/config";
import { pool } from "../db";
import { runMigrations } from "./runner";

async function main() {
  const direction = process.argv[2] === "down" ? "down" : "up";
  console.log(`[migrations] Running migrations (${direction})...`);
  const result = await runMigrations(pool, { direction });
  const count = direction === "down" ? result.reverted.length : result.applied.length;
  console.log(`[migrations] Successfully finished (${count} migrations ${direction === "down" ? "rolled back" : "applied"}).`);
  await pool.end();
}

main().catch((err) => {
  console.error("[migrations] Fatal error running migrations:", err);
  process.exit(1);
});
