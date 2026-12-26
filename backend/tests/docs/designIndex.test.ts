import fs from "node:fs";
import path from "node:path";

/**
 * Issue #476: every design note under backend/docs/design and
 * contract/docs/design has an entry with a status in its directory index,
 * the indexes have no dangling links, and the root/backend/contract READMEs
 * link to them.
 */
describe("design note indexes (#476)", () => {
  const repoRoot = path.resolve(__dirname, "../../..");

  const designDirs = [
    { dir: "backend/docs/design", label: "backend" },
    { dir: "contract/docs/design", label: "contract" },
  ];

  function designFiles(dir: string): string[] {
    const absolute = path.join(repoRoot, dir);
    return fs
      .readdirSync(absolute)
      .filter((name) => name.endsWith(".md") && name !== "README.md")
      .sort();
  }

  function relativeMarkdownLinks(content: string): string[] {
    const links: string[] = [];
    for (const match of content.matchAll(/\]\(([^)]+)\)/g)) {
      const target = match[1].trim().split("#")[0];
      if (!target || /^(?:https?:|mailto:)/i.test(target)) continue;
      if (target.endsWith(".md")) links.push(target);
    }
    return links;
  }

  for (const { dir, label } of designDirs) {
    describe(`${label} design index`, () => {
      const indexPath = path.join(repoRoot, dir, "README.md");
      const index = fs.readFileSync(indexPath, "utf8");
      const files = designFiles(dir);

      it("indexes every design note with a status", () => {
        const missing: string[] = [];
        const withoutStatus: string[] = [];

        for (const file of files) {
          const row = index
            .split(/\r?\n/)
            .find((line) => line.includes(file));
          if (!row) {
            missing.push(file);
            continue;
          }
          if (!/\|\s*(Implemented|Proposed|Partially implemented|Partial|Decision record|Reference)/.test(row)) {
            withoutStatus.push(file);
          }
        }

        expect(files.length).toBeGreaterThan(0);
        expect(missing).toEqual([]);
        expect(withoutStatus).toEqual([]);
      });

      it("has no dangling relative links in the index", () => {
        const indexDir = path.dirname(indexPath);
        const missing: string[] = [];
        for (const target of relativeMarkdownLinks(index)) {
          if (!fs.existsSync(path.resolve(indexDir, target))) {
            missing.push(target);
          }
        }
        expect(missing).toEqual([]);
      });

      it("only links existing design notes", () => {
        const linked = new Set(
          relativeMarkdownLinks(index).map((link) => path.basename(link))
        );
        const known = new Set(files);
        for (const basename of linked) {
          expect(known.has(basename)).toBe(true);
        }
      });
    });
  }

  it("links both indexes from the root README and each area README", () => {
    const rootReadme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const backendReadme = fs.readFileSync(path.join(repoRoot, "backend/README.md"), "utf8");
    const contractReadme = fs.readFileSync(path.join(repoRoot, "contract/README.md"), "utf8");

    expect(rootReadme).toContain("backend/docs/design/README.md");
    expect(rootReadme).toContain("contract/docs/design/README.md");
    expect(backendReadme).toContain("docs/design/README.md");
    expect(contractReadme).toContain("docs/design/README.md");
  });

  it("records the verified implementation status of major designs", () => {
    const backendIndex = fs.readFileSync(
      path.join(repoRoot, "backend/docs/design/README.md"),
      "utf8"
    );
    const contractIndex = fs.readFileSync(
      path.join(repoRoot, "contract/docs/design/README.md"),
      "utf8"
    );

    // The old index linked a non-existent file; keep it fixed.
    expect(backendIndex).not.toContain("287-fee-estimate-accuracy.md");
    expect(backendIndex).toMatch(/\]\(\.\/fee-estimate-accuracy\.md\).*Implemented/);
    expect(backendIndex).toMatch(/\]\(\.\/257-unified-cache\.md\).*Partially implemented/);
    expect(backendIndex).toMatch(/\]\(\.\/259-anchor-integration\.md\).*Proposed/);

    const escapeDot = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const implemented of [
      "record_spend_boundary.md",
      "smart-accounts.md",
      "storage-layout.md",
      "pause-scope-and-role-timelock.md",
      "wiring-reentrancy-threat-model.md",
    ]) {
      expect(contractIndex).toMatch(new RegExp(`${escapeDot(implemented)}.*Implemented`));
    }
    for (const proposed of [
      "allowance-expiry-and-ttl.md",
      "batched-send.md",
      "guardian-consent-two-step.md",
      "guardian-liveness-checks.md",
      "scheduled-payments.md",
      "version-introspection.md",
    ]) {
      expect(contractIndex).toMatch(new RegExp(`${escapeDot(proposed)}.*Proposed`));
    }
  });
});
