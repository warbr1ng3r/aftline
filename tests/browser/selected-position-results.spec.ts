import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 320, height: 800 } });

const hit = "Would pay out";
const miss = "Would pay $0";

async function expectPositionResults(page: Page, jupiter: [string, string], polymarket: [string, string], count: number) {
  await expect(page.getByText(`The hypothetical Polymarket position is ${polymarket[0]}.`, { exact: true })).toBeVisible({ timeout: 3_000 });
  const results = page.getByLabel("Hypothetical position payouts");
  await expect(results.locator("dt")).toHaveText([`Your Jupiter Forecast ${jupiter[0]}`, `Your Polymarket ${polymarket[0]}`], { timeout: 3_000 });
  await expect(results.locator("dd")).toHaveText([jupiter[1], polymarket[1]]);
  await expect(page.getByText(`${count} of your 2 positions pay out`)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test("shows both zero payouts and both winning legs in the two opposing archive cases", async ({ page }) => {
  for (const [url, jupiter, polymarket] of [
    ["/compare?side=DOWN", "DOWN", "UP"],
    ["/compare?example=reverse&side=UP", "UP", "DOWN"],
  ]) {
    await page.goto(url);
    await expect(page.getByRole("button", { name: `Jupiter ${jupiter}`, exact: true })).toHaveAttribute("aria-pressed", "true");
    await expectPositionResults(page, [jupiter, miss], [polymarket, miss], 0);

    await page.getByRole("button", { name: `Jupiter ${polymarket}`, exact: true }).click();
    await expectPositionResults(page, [polymarket, hit], [jupiter, hit], 2);
  }
});

test("identifies which selected position would pay when the venues settle the same way", async ({ page }) => {
  const market = "https://polymarket.com/event/btc-updown-15m-1796286600";
  await page.goto(`/compare?${new URLSearchParams({ market, recheck: "1", side: "UP" })}`);
  await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
  await expectPositionResults(page, ["UP", hit], ["DOWN", miss], 1);

  await page.getByRole("button", { name: "Jupiter DOWN", exact: true }).click();
  await expectPositionResults(page, ["DOWN", miss], ["UP", hit], 1);
});
