import { expect, test } from "@playwright/test";

test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });

test("opens both official pricing references by keyboard from a saved comparison", async ({ page }) => {
  await page.goto("/compare?side=DOWN");
  const rules = page.getByRole("region", { name: "Settlement rules" });
  const jupiter = rules.getByRole("link", { name: "Jupiter Forecast rules" });
  const polymarket = rules.getByRole("link", { name: "Polymarket TWAP docs" });
  await expect(rules.getByText("Chainlink BTC/USD spot")).toBeVisible();
  await expect(rules.getByText("Trailing 60-second average", { exact: true })).toBeVisible();
  await expect(jupiter).toHaveAttribute("href", "https://developers.jup.ag/docs/prediction/forecast#markets");
  await expect(polymarket).toHaveAttribute("href", "https://docs.polymarket.com/market-data/realtime-data#twap-prices");

  const context = page.context();
  await context.route(url => ["developers.jup.ag", "docs.polymarket.com"].includes(url.hostname), route =>
    route.fulfill({ contentType: "text/html", body: "<title>Official documentation</title>" }));
  await jupiter.focus();
  await expect(jupiter).toBeFocused();
  for (const link of [jupiter, polymarket]) {
    await expect(link).toBeFocused();
    const [opened] = await Promise.all([page.waitForEvent("popup"), page.keyboard.press("Enter")]);
    await opened.waitForURL((await link.getAttribute("href"))!);
    await opened.close();
    await page.keyboard.press("Tab");
  }

  await expect(page.getByText("Matches finalized payout")).toHaveCount(2);
  await expect(page.getByText("0 of 2 positions pay out")).toBeVisible();
  await expect(page.getByTestId("combined-payout")).toContainText("$0 + $0");
  await expect(page.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});
