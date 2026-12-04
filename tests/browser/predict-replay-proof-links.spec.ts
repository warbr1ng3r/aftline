import { expect, test } from "@playwright/test";

test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 568 } });

test("opens both recorded PREDICT receipts by keyboard without JavaScript", async ({ page }) => {
  await page.route("**/receipts/*", route => route.fulfill({ contentType: "text/html", body: "<title>Recorded receipt</title>" }));
  const receipts = [
    ["Solana transaction count receipt", "/receipts/5fRwufugEMuuBdP7KFtTGwf6RGPqUuaNSe5khH6jQMs2YHDuMZfoZVaWbsmN96crVzikjZC8KzftnU9qWq2ccq3C"],
    ["Coinbase SOL/USD receipt", "/receipts/3SVv91fUVVN2Se5MMpuMq5oLYunKaDm1LNqxktmpCuRcr89wPNDZDdSWVE2fbwwanof6GSF4sBLugf9y4ZefXAYE"],
  ];
  for (const [index, [name, path]] of receipts.entries()) {
    await page.goto("/try");
    await expect(page.getByRole("button", { name: /^(YES|NO)$/ })).toHaveCount(0, { timeout: 3_000 });
    await expect(page.locator("noscript p").filter({ hasText: "The interactive replay requires JavaScript." })).toBeVisible();
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Receipts" }).focus();
    for (let tab = 0; tab <= index; tab++) await page.keyboard.press("Tab");
    const proof = page.getByRole("link", { name });
    await expect(proof).toBeFocused();
    await expect(proof).toBeInViewport({ ratio: 1 });
    await expect(proof).toHaveAttribute("href", path);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(url => url.pathname === path);
  }
});
