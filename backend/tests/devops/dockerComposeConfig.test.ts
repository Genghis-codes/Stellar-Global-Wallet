import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";

interface ComposeService {
  build?: string | { context?: string; dockerfile?: string; target?: string };
  command?: string | string[];
  env_file?: string | Array<string | { path: string; required?: boolean }>;
  depends_on?: Record<string, string | { condition?: string }> | string[];
  healthcheck?: {
    test?: string | string[];
    interval?: string;
    timeout?: string;
    retries?: number;
  };
  restart?: string;
  profiles?: string[];
}

interface ComposeFile {
  services: Record<string, ComposeService>;
}

/**
 * Issue #475: the local compose stack must healthcheck Postgres/Redis and
 * seed demo data in dependency order so `docker compose up` is reliable.
 */
describe("docker compose seed and healthchecks (#475)", () => {
  const repoRoot = path.resolve(__dirname, "../../..");
  const composePath = path.join(repoRoot, "docker-compose.yml");
  const compose = parse(fs.readFileSync(composePath, "utf8")) as ComposeFile;
  const services = compose.services;

  const dependsOnCondition = (service: string, dependency: string): string | undefined => {
    const deps = services[service]?.depends_on;
    if (!deps || Array.isArray(deps)) return undefined;
    const entry = deps[dependency];
    return typeof entry === "string" ? entry : entry?.condition;
  };

  const healthcheckCommand = (service: string): string => {
    const test = services[service]?.healthcheck?.test;
    return Array.isArray(test) ? test.join(" ") : (test ?? "");
  };

  it("healthchecks Postgres and Redis and orders the backend after them", () => {
    expect(healthcheckCommand("postgres")).toContain("pg_isready");
    expect(healthcheckCommand("redis")).toContain("redis-cli");
    expect(healthcheckCommand("redis")).toContain("ping");
    expect(healthcheckCommand("backend")).toContain("/health");

    for (const service of ["postgres", "redis", "backend"]) {
      expect(services[service]?.healthcheck?.interval).toBeTruthy();
      expect(services[service]?.healthcheck?.timeout).toBeTruthy();
      expect(services[service]?.healthcheck?.retries).toBeGreaterThan(0);
    }

    expect(dependsOnCondition("backend", "postgres")).toBe("service_healthy");
    expect(dependsOnCondition("backend", "redis")).toBe("service_healthy");
  });

  it("defines a one-shot seed service that runs the demo seed before the backend", () => {
    const seed = services.seed;
    expect(seed).toBeDefined();
    expect(seed?.profiles).toBeUndefined();
    expect(seed?.restart).toBe("no");
    expect(seed?.build).toMatchObject({
      context: ".",
      dockerfile: "backend/Dockerfile",
      target: "seed",
    });
    expect(seed?.command).toEqual(["npm", "run", "seed:demo", "--workspace", "backend"]);
    expect(seed?.env_file).toEqual([{ path: "backend/.env", required: false }]);
    expect(dependsOnCondition("seed", "postgres")).toBe("service_healthy");
    expect(dependsOnCondition("seed", "redis")).toBe("service_healthy");
    expect(dependsOnCondition("backend", "seed")).toBe("service_completed_successfully");
  });

  it("has a Dockerfile seed stage and a working seed script entry point", () => {
    const dockerfile = fs.readFileSync(
      path.join(repoRoot, "backend/Dockerfile"),
      "utf8"
    );
    expect(dockerfile).toMatch(/FROM deps AS seed/);

    const backendPkg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "backend/package.json"), "utf8")
    ) as { scripts: Record<string, string> };
    expect(backendPkg.scripts["seed:demo"]).toContain("scripts/seed-demo-wallet.ts");
    expect(fs.existsSync(path.join(repoRoot, "backend/scripts/seed-demo-wallet.ts"))).toBe(true);
  });

  it("documents the compose and seed workflow in the READMEs", () => {
    const rootReadme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const backendReadme = fs.readFileSync(path.join(repoRoot, "backend/README.md"), "utf8");
    expect(rootReadme).toMatch(/docker compose up --build/);
    // `up` runs the seed; the re-run command is documented once, in either README.
    expect(`${rootReadme}\n${backendReadme}`).toMatch(/docker compose up seed/);
    expect(backendReadme).toMatch(/docker compose up --build/);
    expect(backendReadme).toMatch(/seed:demo/);
  });
});
