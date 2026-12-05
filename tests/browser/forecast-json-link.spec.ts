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
  // Routed for the whole context: the JSON link opens a new tab, and that tab's request must stay offline too.
  await page.context().route(url => url.pathname === exportPath, route => {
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
  const opener = page.url();
  // Like the other ↗ links, the JSON opens in a new tab and leaves the comparison in place.
  const [tab, request] = await Promise.all([
    page.waitForEvent("popup"),
    page.context().waitForEvent("request", { predicate: item =>
      new URL(item.url()).pathname === exportPath && item.isNavigationRequest() }),
    page.keyboard.press("Enter"),
  ]);
  expect(request.method()).toBe("GET");
  expect(request.frame().page()).toBe(tab);
  expect(new URL(request.url()).searchParams.toString()).toBe(imported.params.toString());
  expect(page.url()).toBe(opener);
  await tab.close();

  await page.goto(`${imported.path}&jupiter=${imported.jupiter}`);
  await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
  await expect(exported).toHaveCount(0);

  const receiver = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });
  try {
    const saved = await receiver.newPage();
    await saved.goto(new URL(receipts[0].path, page.url()).href);
    await expect(saved.getByRole("link", { name: "Open receipt JSON" }))
      .toHaveAttribute("href", `${exportPath}?${receipts[0].params}`);

    const pinned = new URL(imported.path, page.url());
    pinned.searchParams.set("receipt", imported.params.get("receipt")!);
    await saved.goto(pinned.href);
    const strip = saved.getByRole("region", { name: "Matched UTC window" });
    await expect(strip.getByRole("button", { name: "Copy receipt link" })).toHaveCount(0, { timeout: 3_000 });
    const canonical = new URLSearchParams({ market: imported.params.get("market")!, recheck: "1",
      receipt: imported.params.get("receipt")! });
    const native = strip.getByRole("link", { name: "Open receipt link", exact: true });
    await expect(native).toHaveAttribute("href", `/compare?${canonical}`);
    await expect(strip.getByRole("link", { name: "Open receipt JSON" })).toBeVisible();
    const positions = saved.locator(".position-check");
    const nativeComparison = positions.getByRole("link", { name: "Open comparison link", exact: true });
    const selected = new URLSearchParams(canonical);
    selected.set("side", "UP");
    await expect(nativeComparison).toHaveAttribute("href", `/compare?${selected}#opposing-positions`, { timeout: 3_000 });
    await nativeComparison.focus();
    await saved.keyboard.press("Enter");
    await expect(saved).toHaveURL(url => url.search === `?${selected}` && url.hash === "#opposing-positions");
    await expect(positions.getByRole("button", { name: "Jupiter UP", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(saved.getByLabel("Hypothetical position payouts").locator("dt")).toHaveText(["Your Jupiter Forecast UP", "Your Polymarket DOWN"]);
    await expect(saved.getByText("1 of your 2 positions pay out")).toBeVisible();
    await native.focus();
    await saved.keyboard.press("Enter");
    await expect(saved).toHaveURL(url => url.searchParams.toString() === canonical.toString());
    await expect(saved.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
    await positions.getByText("Check opposing positions", { exact: true }).click();
    await expect(positions.getByRole("button", { name: "Jupiter DOWN", exact: true })).toBeVisible();
    await expect(nativeComparison).toHaveCount(0);
    expect(await saved.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    await receiver.close();
  }
});
