import { expect, test } from "@playwright/test";

test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 568 } });

const receipts = [
  ["Solana transaction count receipt", "/receipts/5fRwufugEMuuBdP7KFtTGwf6RGPqUuaNSe5khH6jQMs2YHDuMZfoZVaWbsmN96crVzikjZC8KzftnU9qWq2ccq3C"],
  ["Coinbase SOL/USD receipt", "/receipts/3SVv91fUVVN2Se5MMpuMq5oLYunKaDm1LNqxktmpCuRcr89wPNDZDdSWVE2fbwwanof6GSF4sBLugf9y4ZefXAYE"],
  ["Solana block production receipt", "/receipts/4nSiPn8Yvf2rkknFAKsL8mVDtY7TbCempPuaypUzi2mnDrgujZ7Bvth8PpHjeoKGQoKknb55x8LZ5PWpeQHCyaHN"],
];

test("opens recorded PREDICT receipts by keyboard without JavaScript", async ({ page }) => {
  await page.route("**/receipts/*", route => route.fulfill({ contentType: "text/html", body: "<title>Recorded receipt</title>" }));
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

test.describe("with delayed scripts", () => {
  test.use({ javaScriptEnabled: true });

  test("opens a recorded receipt before hydration and keeps receipt focus as scripts load", async ({ page }) => {
    const scripts = Promise.withResolvers<void>();
    let waitingScripts = 0;
    await page.route("**/_next/static/**/*.js", async route => {
      waitingScripts++;
      await scripts.promise;
      await route.continue();
    });
    await page.route("**/receipts/*", route => route.fulfill({ contentType: "text/html", body: "<title>Recorded receipt</title>" }));
    const [name, path] = receipts[0];
    const proof = page.getByRole("link", { name });
    const yes = page.getByRole("button", { name: "YES", exact: true });

    async function focusReceiptWhileLoading() {
      await page.goto("/try", { waitUntil: "commit" });
      await expect.poll(() => waitingScripts).toBeGreaterThan(0);
      await expect(yes).toHaveCount(0);
      await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Receipts" }).focus();
      await page.keyboard.press("Tab");
      await expect(proof).toBeFocused({ timeout: 3_000 });
    }

    try {
      await focusReceiptWhileLoading();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(url => url.pathname === path);
      await focusReceiptWhileLoading();
      scripts.resolve();
      await expect(yes).toBeEnabled();
      await expect(proof).toBeFocused();
      await expect(proof).toBeInViewport({ ratio: 1 });
    } finally {
      scripts.resolve();
    }
  });
});
