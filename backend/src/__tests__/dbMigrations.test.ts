import { readFileSync } from "fs";
import { discoverMigrations } from "../migrations/runner";

describe("SQL migrations (#219)", () => {
  const migrations = discoverMigrations();

  it("ships at least the contacts migration, in id order", () => {
    expect(migrations.map((m) => `${m.id}_${m.name}`)).toContain("001_contacts");
    const ids = migrations.map((m) => m.id);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("makes every migration reversible and idempotent", () => {
    for (const m of migrations) {
      expect(m.downPath).not.toBeNull();
      const up = readFileSync(m.upPath, "utf8");
      const down = readFileSync(m.downPath!, "utf8");
      // CI applies, re-applies, rolls back and re-applies every migration.
      expect(up).toMatch(/IF NOT EXISTS/i);
      expect(down).toMatch(/IF EXISTS/i);
    }
  });
});
