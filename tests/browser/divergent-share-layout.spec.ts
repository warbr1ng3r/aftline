import { expect, test } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };

test("fits divergent receipt decisions and native links at 200% browser text size", async ({ browser, browserName }) => {
  test.skip(browserName !== "chromium", "Uses Chromium's native text-size setting through CDP");
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
    const archived = windows.find(window => window.opensAt === 1796314500)!;
    const market = `https://jup.ag/prediction/BISON-${archived.jupiter.market}`;
    const receipt = [archived.jupiter.openingTransaction, archived.jupiter.settlementTransaction,
      archived.polymarket.reportTransaction, archived.polymarket.settlementTransaction].join(",");
    for (const [width, side, count] of [[701, "UP", 2], [1440, "DOWN", 0]] as const) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`/compare?side=${side}`);
      await expect(page.getByText(`${count} of your 2 positions pay out`)).toBeVisible();
      const share = page.getByRole("link", { name: "Open comparison link", exact: true });
      const json = page.getByRole("link", { name: "Open receipt JSON" });
      await expect(share).toHaveAttribute("href", `/compare?side=${side}#opposing-positions`);
      await expect(json).toHaveAttribute("href", `/api/forecast/receipt?${new URLSearchParams({ market, receipt })}`);
      const geometry = await page.evaluate(() => {
        const payoutCells = [...document.querySelectorAll(".position-check .facts dd")];
        return {
          font: getComputedStyle(document.documentElement).fontSize,
          pageFits: document.documentElement.scrollWidth <= window.innerWidth,
          payoutsFit: payoutCells.every(cell => cell.clientWidth > 0 && cell.scrollWidth <= cell.clientWidth),
        };
      });
      expect(geometry).toEqual({ font: "32px", pageFits: true, payoutsFit: true });
      await page.getByRole("button", { name: "Jupiter DOWN", exact: true }).focus();
      await page.keyboard.press("Tab");
      await expect(share).toBeFocused();
      await expect(share).toBeInViewport({ ratio: 1 });
      await page.getByRole("link", { name: "Open receipt link", exact: true }).focus();
      await page.keyboard.press("Tab");
      await expect(json).toBeFocused();
      await expect(json).toBeInViewport({ ratio: 1 });
    }
  } finally {
    await context.close();
  }
});
