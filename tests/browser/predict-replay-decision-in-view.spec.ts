import { expect, test } from "@playwright/test";

test.use({ hasTouch: true, reducedMotion: "reduce", viewport: { width: 320, height: 568 } });

test("reveals a replay decision after tapping a choice at the bottom of the screen", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Uses Chromium touchscreen input.");

  for (const market of ["Solana transaction count", "Coinbase SOL/USD"]) {
    await page.goto("/try");
    await page.getByRole("button", { name: market, exact: true }).tap();
    const yes = page.getByRole("button", { name: "YES", exact: true });
    await yes.evaluate(button => window.scrollBy(0, button.getBoundingClientRect().bottom - innerHeight + 10));
    await expect(yes).toBeInViewport({ ratio: 1 });
    const box = (await yes.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.getByRole("heading", { name: "Blocked before signing" })).toBeInViewport({ ratio: 1, timeout: 3_000 });

    const no = page.getByRole("button", { name: "NO", exact: true });
    await no.focus();
    const scrollBefore = await page.evaluate(() => scrollY);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Matches the rule" })).toBeInViewport({ ratio: 1 });
    await expect(no).toBeFocused();
    expect(await page.evaluate(() => scrollY)).toBe(scrollBefore);
  }
});
