import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 3100);

/**
 * Smoke tests against a production build (`npm run build` first). No backend
 * is needed: every call to NEXT_PUBLIC_API_URL is intercepted in e2e/fixtures.ts.
 */
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      // E2E_CHROME_CHANNEL=chrome runs against an installed Google Chrome instead of the bundled Chromium.
      use: { ...devices["Desktop Chrome"], channel: process.env.E2E_CHROME_CHANNEL || undefined },
    },
  ],
  webServer: {
    command: `npx next start -p ${PORT}`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
