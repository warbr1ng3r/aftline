import { expect, test } from "@playwright/test";

test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });

test("finds all six opposing outcomes and returns to the full journal by keyboard", async ({ page }) => {
  await page.goto("/evidence");
  const views = page.getByRole("navigation", { name: "Journal views" });
  const all = views.getByRole("link", { name: "All 48 windows" });
  const opposite = views.getByRole("link", { name: "6 opposite outcomes" });
  const table = page.getByRole("table", { name: "Verified BTC settlement windows" });
  await expect(all).toHaveAttribute("aria-current", "page", { timeout: 3_000 });
  await expect(table.getByRole("row")).toHaveCount(49);
  await expect(table.getByRole("link", { name: /\btx\b/ })).toHaveCount(192);

  await all.focus();
  await page.keyboard.press("Tab");
  await expect(opposite).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/evidence\?view=opposite$/);
  await expect(opposite).toHaveAttribute("aria-current", "page");
  await expect(table.getByRole("row")).toHaveCount(7);
  await expect(table.getByRole("link", { name: /\btx\b/ })).toHaveCount(24);

  for (const [time, opensAt, jupiter, polymarket] of [
    ["08:15–08:30", 1796285700, "DOWN", "UP"],
    ["09:00–09:15", 1796288400, "UP", "DOWN"],
    ["11:00–11:15", 1796295600, "UP", "DOWN"],
    ["11:15–11:30", 1796296500, "DOWN", "UP"],
    ["11:30–11:45", 1796297400, "DOWN", "UP"],
    ["16:15–16:30", 1796314500, "UP", "DOWN"],
  ] as const) {
    const row = table.getByRole("row").filter({ hasText: time });
    await expect(row.getByRole("cell").nth(0).getByText(jupiter, { exact: true })).toBeVisible();
    await expect(row.getByRole("cell").nth(1).getByText(polymarket, { exact: true })).toBeVisible();
    const link = row.getByRole("rowheader").getByRole("link", { name: "Recheck" });
    const market = `https://polymarket.com/event/btc-updown-15m-${opensAt}`;
    await expect(link).toHaveAttribute("href", `/compare?${new URLSearchParams({ market, recheck: "1" })}`);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await all.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/evidence$/);
  await expect(table.getByRole("row")).toHaveCount(49);
});
