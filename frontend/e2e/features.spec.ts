import { ACCOUNT, API, expect, signIn, test } from "./fixtures";

const ALICE = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("contacts: add a contact, keep it across reloads and send to it", async ({ page }) => {
  await page.goto("/contacts");
  await page.getByRole("button", { name: "Add your first contact" }).click();
  const dialog = page.getByRole("dialog", { name: "New contact" });
  await dialog.getByLabel("Name").fill("Alice");
  await dialog.getByLabel("Address").fill(ALICE);
  await dialog.getByRole("button", { name: "Save" }).click();

  const list = page.getByRole("list", { name: "Contacts" });
  await expect(list.getByText("Alice")).toBeVisible();

  await page.reload();
  await expect(page.getByRole("list", { name: "Contacts" }).getByText("Alice")).toBeVisible();

  await page.getByRole("link", { name: "Send to Alice" }).click();
  await expect(page).toHaveURL(new RegExp(`/send\\?to=${ALICE}`));
});

test("insights: summarises mocked payments", async ({ page }) => {
  const now = Date.now();
  // Registered after the fixture's catch-all, so it takes precedence for this route.
  await page.route(`${API}/api/v1/account/*/payments*`, (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        items: [
          { id: "1", type: "payment", transactionHash: "a".repeat(64), createdAt: new Date(now - 86_400_000).toISOString(), from: ALICE, to: ACCOUNT, amount: "25", assetType: "native", flags: [] },
          { id: "2", type: "payment", transactionHash: "b".repeat(64), createdAt: new Date(now - 2 * 86_400_000).toISOString(), from: ACCOUNT, to: ALICE, amount: "10", assetType: "native", flags: [] },
        ],
        nextCursor: null,
        hasMore: false,
      }),
    }),
  );
  await page.goto("/insights");
  await expect(page.getByRole("heading", { name: "Insights" })).toBeVisible();
  await expect(page.getByText("2 payments")).toBeVisible();
  await expect(page.getByRole("img", { name: /Sent and received XLM per month/ })).toBeVisible();
  await page.getByRole("button", { name: "Show table" }).click();
  await expect(page.getByRole("table")).toContainText("25");
});
