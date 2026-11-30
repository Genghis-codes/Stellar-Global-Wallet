import { ACCOUNT, expect, signIn, test } from "./fixtures";

test("landing page renders the connect call to action", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText(/Connect Freighter and sign a one-time challenge/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect Freighter" }).or(page.getByRole("link", { name: "Install Freighter" }))).toBeVisible();
});

test.describe("signed in", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
  });

  test("dashboard shows balances inside the shell", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    await expect(page.getByText("Total XLM")).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
    await expect(page.getByText(ACCOUNT.slice(0, 4)).first()).toBeVisible();
  });

  test("navigates to settings and switches tabs", async ({ page }) => {
    await page.goto("/dashboard");
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(/\/settings/);
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Display currency" })).toHaveValue("USD");

    await page.getByRole("tab", { name: "Network" }).click();
    await expect(page).toHaveURL(/tab=network/);
    await expect(page.getByText("Operational")).toBeVisible();
  });

  test("skip link moves focus to the main content", async ({ page }) => {
    await page.goto("/settings");
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to main content" });
    await expect(skip).toBeFocused();
    await skip.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();
  });

  test("pages are served with a nonce-based CSP", async ({ page }) => {
    const response = await page.goto("/settings");
    const csp = response?.headers()["content-security-policy"] ?? "";
    expect(csp).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
    expect(csp).toContain("frame-ancestors 'none'");
  });
});
