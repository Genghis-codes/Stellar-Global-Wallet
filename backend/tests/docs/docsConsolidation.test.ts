import fs from "node:fs";
import path from "node:path";

/**
 * Issue #477: README.md is the single project overview. HACKMD.md is a
 * pointer stub, and docs that used to repeat the old (stale) overview must
 * not contradict the current repository layout.
 */
describe("documentation consolidation (#477)", () => {
  const repoRoot = path.resolve(__dirname, "../../..");
  const read = (relativePath: string) =>
    fs.readFileSync(path.join(repoRoot, relativePath), "utf8");

  const readme = read("README.md");
  const hackmd = read("HACKMD.md");

  it("keeps README.md as the canonical overview with accurate project facts", () => {
    expect(readme).toContain("# Stellar Global Wallet");
    expect(readme).toContain("Express 5");
    expect(readme).toContain("Next.js");
    expect(readme).toContain("packages/sdk");
    expect(readme).toContain("backend/openapi.yaml");
    expect(readme).toContain("docker compose");
    expect(readme).toContain("Soroban");

    expect(readme).not.toMatch(/Express 4/);
    expect(readme).not.toMatch(/frontend-not%20started/i);
    expect(readme).not.toMatch(/no client\s*·\s*no SDK\s*·\s*no OpenAPI/i);
    expect(readme).not.toMatch(/frontend[^\n]*not (?:been )?built/i);
  });

  it("turns HACKMD.md into a short pointer to README.md with no conflicting claims", () => {
    const lines = hackmd.split(/\r?\n/).filter((line) => line.trim().length > 0);
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(hackmd).toContain("README.md");
    expect(hackmd).not.toMatch(/```mermaid/);
    expect(hackmd).not.toMatch(/Express 4/);
    expect(hackmd).not.toMatch(/not started/i);
    expect(hackmd).not.toMatch(/does not exist/i);
    expect(hackmd).not.toMatch(/no client\s*·\s*no SDK\s*·\s*no OpenAPI/i);
    expect(readme).toContain("HACKMD.md");
  });

  it("removes contradictory stale claims from cross-referenced docs", () => {
    const staleDocs: Array<{ file: string; forbidden: RegExp[] }> = [
      {
        file: "CONTRIBUTING.md",
        forbidden: [
          /Neither exists yet/,
          /no published client SDK package/i,
          /frontend\/\s+Next\.js web app \(planned/i,
          /README\.md#%EF%B8%8F-architecture/,
        ],
      },
      {
        file: "docs/specs/analytics.md",
        forbidden: [/both planned/i, /\[HACKMD\.md\]/],
      },
      {
        file: "backend/docs/security/csp.md",
        forbidden: [/There is no web frontend/i, /`HACKMD\.md`/],
      },
      {
        file: "backend/docs/api/rate-limits.md",
        forbidden: [
          /does not have a client SDK package/i,
          /frontend\/` and\s+`mobile\/` are not started/i,
        ],
      },
      {
        file: ".github/ISSUE_TEMPLATE/frontend_task.yml",
        forbidden: [/apps are not built yet/i, /HACKMD\.md/],
      },
    ];

    for (const { file, forbidden } of staleDocs) {
      const content = read(file);
      for (const pattern of forbidden) {
        expect(content).not.toMatch(pattern);
      }
    }
  });

  it("has no dangling relative links in README.md or HACKMD.md", () => {
    const missing: string[] = [];
    for (const file of ["README.md", "HACKMD.md"]) {
      const content = read(file);
      const baseDir = path.dirname(path.join(repoRoot, file));
      for (const match of content.matchAll(/\]\(([^)]+)\)/g)) {
        const rawTarget = match[1].trim();
        if (
          !rawTarget ||
          rawTarget.startsWith("#") ||
          /^(?:https?:|mailto:)/i.test(rawTarget) ||
          rawTarget.startsWith("<")
        ) {
          continue;
        }
        const target = rawTarget.split("#")[0].split("?")[0];
        if (!target) continue;
        const resolved = path.resolve(baseDir, target);
        if (!fs.existsSync(resolved)) {
          missing.push(`${file} -> ${rawTarget}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
