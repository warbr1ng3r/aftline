import { expect, test } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };

test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });

test("opens the current BTC comparison from the walkthrough by keyboard", async ({ page }) => {
  await page.goto("/walkthrough");
  const live = page.getByRole("link", { name: "Open live BTC window", exact: true });
  await expect(live).toHaveAttribute("href", "/compare?live=1", { timeout: 3_000 });
  await live.focus();
  await expect(live).toBeInViewport({ ratio: 1 });
  for (const name of ["Open the $0 + $0 receipt", "Open the recorded live window", "Open all 48 verified windows"]) {
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name, exact: true })).toBeFocused();
  }

  await live.focus();
  await expect(live).toBeFocused();
  const requested = new URL("/compare?live=1", page.url());
  const quarterHour = () => Math.floor(Date.now() / 900_000) * 900;
  const response = page.waitForResponse(response => response.url() === requested.href);
  const before = quarterHour();
  await page.keyboard.press("Enter");
  const redirect = await response;
  expect(redirect.status()).toBe(307);
  expect(redirect.request().method()).toBe("GET");
  const target = new URL(redirect.headers().location, requested);
  expect(target.pathname).toBe("/compare");
  expect([before, quarterHour()].map(start => `https://polymarket.com/event/btc-updown-15m-${start}`))
    .toContain(target.searchParams.get("market"));
});

test("opens the exact two walkthrough receipts by keyboard without JavaScript", async ({ page }) => {
  const jsonPath = "/api/forecast/receipt";
  await page.route(url => url.pathname === jsonPath, route => route.fulfill({ json: { fixture: true } }));
  await page.goto("/walkthrough");
  const walkthroughUrl = page.url();
  const knownRecorded = page.getByRole("link", { name: "Open the recorded live window" });
  const recorded = new URL((await knownRecorded.getAttribute("href"))!, walkthroughUrl).searchParams;
  expect(recorded.get("side")).toBe("DOWN");
  const reference = windows.find(window => window.opensAt === 1796314500)!;
  const referenceReceipt = [reference.jupiter.openingTransaction, reference.jupiter.settlementTransaction,
    reference.polymarket.reportTransaction, reference.polymarket.settlementTransaction].join(",");

  const video = page.getByLabel("Aftline product walkthrough");
  await expect(video).toHaveAttribute("controls", "");
  await expect(video).toHaveAttribute("poster", "/walkthrough.jpg");
  await expect(video.locator("source")).toHaveAttribute("src", "/walkthrough.mp4");
  await expect(video.locator("track[kind=captions][srclang=en]")).toHaveAttribute("src", "/walkthrough.en.vtt");
  const clip = await page.request.head("/walkthrough.mp4");
  expect(clip.ok()).toBe(true);
  expect(clip.headers()["content-type"]).toMatch(/^video\/mp4/);
  const captions = await page.request.get("/walkthrough.en.vtt");
  expect(captions.ok()).toBe(true);
  expect(await captions.text()).toMatch(/^WEBVTT/);
  await expect(page.getByRole("link", { name: "Open the $0 + $0 receipt" })).toHaveAttribute("href", "/compare");
  await expect(page.getByRole("link", { name: "Recheck the receipt" })).toHaveAttribute("href", "/compare?recheck=1");
  await expect(page.getByRole("link", { name: "Open all 48 verified windows" })).toHaveAttribute("href", "/evidence");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  const cases = [
    { section: "Recorded live window", label: "Open recorded window receipt JSON", market: recorded.get("market")!, receipt: recorded.get("receipt")! },
    { section: "How Aftline verifies Jupiter on Solana", label: "Open $0 + $0 receipt JSON",
      market: `https://jup.ag/prediction/BISON-${reference.jupiter.market}`, receipt: referenceReceipt },
  ];
  for (const { section, label, market, receipt } of cases) {
    expect(receipt.split(",")).toHaveLength(4);
    const href = `${jsonPath}?${new URLSearchParams({ market, receipt })}`;
    const link = page.getByRole("region", { name: section }).getByRole("link", { name: label });
    await expect(link).toHaveAttribute("href", href, { timeout: 3_000 });
    await link.focus();
    await expect(link).toBeFocused();
    const navigation = page.waitForResponse(response => new URL(response.url()).pathname === jsonPath);
    await page.keyboard.press("Enter");
    const response = await navigation;
    expect(response.request().method()).toBe("GET");
    expect(response.url()).toBe(new URL(href, walkthroughUrl).href);
    expect(await response.json()).toEqual({ fixture: true });
    await expect(page).toHaveURL(response.url());
    await page.goBack();
    await expect(page).toHaveURL(walkthroughUrl);
  }
});
