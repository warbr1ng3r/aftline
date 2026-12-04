import { expect, test } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };

test.use({ viewport: { width: 320, height: 800 } });

test("opens only the exact machine-readable proof for saved and imported BTC receipts", async ({ browser, page }) => {
  const exportPath = "/api/forecast/receipt";
  const exported = page.getByRole("link", { name: "Open receipt JSON" });
  const copy = page.getByRole("button", { name: "Copy receipt link" });
  const polygonMarket = "https://polymarket.com/event/btc-updown-15m-1796324400";
  const receipts = [
    { path: "/compare?side=UP", opensAt: 1796314500 },
    { path: "/compare?example=reverse&side=DOWN", opensAt: 1796297400 },
    { path: `/compare?${new URLSearchParams({ market: polygonMarket, recheck: "1", side: "UP" })}`, opensAt: 1796324400 },
  ].map(({ path, opensAt }) => {
    const entry = windows.find(window => window.opensAt === opensAt)!;
    const market = `https://jup.ag/prediction/BISON-${entry.jupiter.market}`;
    const receipt = [entry.jupiter.openingTransaction, entry.jupiter.settlementTransaction,
      entry.polymarket.reportTransaction, entry.polymarket.settlementTransaction].join(",");
    return { path, params: new URLSearchParams({ market, receipt }), jupiter: entry.jupiter.settlementTransaction };
  });
  const requests: string[] = [];
  await page.route(url => url.pathname === exportPath, route => {
    requests.push(route.request().url());
    return route.fulfill({ json: { fixture: true } });
  });

  for (const { path, params } of receipts) {
    await page.goto(path);
    await expect(exported).toHaveAttribute("href", `${exportPath}?${params}`);
    await copy.focus();
    await page.keyboard.press("Tab");
    await expect(exported).toBeFocused();
    await expect(exported).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  expect(requests).toHaveLength(0);

  const imported = receipts[2];
  const request = page.waitForRequest(request => new URL(request.url()).pathname === exportPath);
  await page.keyboard.press("Enter");
  const opened = await request;
  expect(opened.method()).toBe("GET");
  expect(new URL(opened.url()).searchParams.toString()).toBe(imported.params.toString());
  await page.waitForURL(opened.url());

  await page.goto(`${imported.path}&jupiter=${imported.jupiter}`);
  await expect(page.getByText("Matches finalized payout")).toHaveCount(2);
  await expect(exported).toHaveCount(0);

  const receiver = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });
  try {
    const saved = await receiver.newPage();
    await saved.goto(new URL(receipts[0].path, page.url()).href);
    await expect(saved.getByRole("link", { name: "Open receipt JSON" }))
      .toHaveAttribute("href", `${exportPath}?${receipts[0].params}`);
  } finally {
    await receiver.close();
  }
});
