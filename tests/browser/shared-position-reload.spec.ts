import { expect, test } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };
import { allowClipboard } from "./fixtures/clipboard";

test.use({ viewport: { width: 320, height: 800 } });

test("keeps a revised shared position on reload without changing the original link or search evidence", async ({ browser, browserName, page }) => {
  const archived = windows.find(window => window.opensAt === 1796297400)!;
  const market = `https://jup.ag/prediction/BISON-${archived.jupiter.market}`;
  const receipt = [archived.jupiter.openingTransaction, archived.jupiter.settlementTransaction,
    archived.polymarket.reportTransaction, archived.polymarket.settlementTransaction].join(",");
  const search = new URLSearchParams({ market, receipt, recheck: "1", side: "UP" });
  await allowClipboard(page.context(), browserName);
  await page.goto("/evidence?view=opposite");
  await page.goto(`/compare?${search}#check-foreign-transaction`);
  const up = page.getByRole("button", { name: "Jupiter UP", exact: true });
  const down = page.getByRole("button", { name: "Jupiter DOWN", exact: true });
  await expect(up).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("0 of your 2 positions pay out")).toBeVisible();
  await page.getByRole("button", { name: "Copy comparison link" }).click();
  await expect(page.getByRole("button", { name: "Link copied" })).toBeVisible();
  const original = await page.evaluate(() => navigator.clipboard.readText());
  const historyLength = await page.evaluate(() => history.length);

  await down.click();
  await expect(down).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(down).toHaveAttribute("aria-pressed", "true", { timeout: 3_000 });
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();
  const revised = new URL(page.url());
  search.set("side", "DOWN");
  expect([...revised.searchParams]).toEqual([...search]);
  expect(revised.hash).toBe("#check-foreign-transaction");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(original);
  expect(await page.evaluate(() => history.length)).toBe(historyLength);

  const receiver = await browser.newContext({ viewport: { width: 320, height: 800 } });
  try {
    const shared = await receiver.newPage();
    await shared.goto(original);
    await expect(shared.getByRole("button", { name: "Jupiter UP", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(shared.getByText("0 of your 2 positions pay out")).toBeVisible();
  } finally {
    await receiver.close();
  }
  await page.goBack();
  await expect(page).toHaveURL(/\/evidence\?view=opposite$/);
  await page.goto(original);
  await expect(up).toHaveAttribute("aria-pressed", "true");
});
