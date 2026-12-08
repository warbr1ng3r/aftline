import { expect, test } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };

test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });

const predictAction = "Replay the PREDICT pre-sign check";

test("serves the $102 pitch and its captions without JavaScript", async ({ page }) => {
  await page.goto("/walkthrough?v=102-example");
  const video = page.getByLabel("Aftline $102 pitch", { exact: true });
  for (const viewport of [{ width: 320, height: 800 }, { width: 1366, height: 900 }]) {
    await page.setViewportSize(viewport);
    await expect(video).toBeInViewport({ ratio: 1 });
  }
  await expect(video.locator("source")).toHaveAttribute("src", "/pitch-102.mp4");
  await expect(video.locator("track[kind=captions][srclang=en]")).toHaveAttribute("src", "/pitch-102.en.vtt");
  const clip = await page.request.head("/pitch-102.mp4");
  expect(clip.ok()).toBe(true);
  expect(clip.headers()["content-type"]).toMatch(/^video\/mp4/);
  const captions = await page.request.get("/pitch-102.en.vtt");
  expect(captions.ok()).toBe(true);
  expect(await captions.text()).toContain("Jupiter DOWN. Polymarket UP.");
  await page.setViewportSize({ width: 320, height: 568 });
  const example = page.getByRole("link", { name: "Try the $102 example" });
  await expect(example).toBeInViewport({ ratio: 1 });
  await example.click();
  await expect(page.getByTestId("risk-net")).toHaveText("−$102.00");
});

test("keeps live and saved proof on the first screen when the video is unavailable", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.route("**/walkthrough.mp4", route => route.fulfill({ status: 503 }));
  await page.goto("/walkthrough");
  const video = page.getByLabel("Aftline product walkthrough");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.networkState)).toBe(3);

  const live = page.getByRole("link", { name: "Open live BTC window", exact: true });
  const saved = page.getByRole("link", { name: "Open the $0 + $0 receipt", exact: true });
  const recorded = page.getByRole("link", { name: "Open the recorded live window", exact: true });
  const exactJson = (await page.getByRole("link", { name: "Open $0 + $0 receipt JSON", exact: true }).getAttribute("href"))!;
  await page.route(url => url.pathname + url.search === exactJson, route => route.fulfill({ json: { fixture: true } }));
  await expect(live).toBeInViewport({ ratio: 1 });
  await expect(saved).toBeInViewport({ ratio: 1 });
  await expect(recorded).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("link", { name: predictAction, exact: true })).toBeInViewport({ ratio: 1 });
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Receipts" }).focus();
  await page.keyboard.press("Tab");
  await expect(live).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(saved).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(recorded).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(saved).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/compare\?side=DOWN#opposing-positions$/);
  const window = page.getByRole("region", { name: "Matched UTC window" });
  await expect(window).toContainText("2026-12-03 · 16:15–16:30");
  await expect(page.getByTestId("combined-payout")).toContainText("$0 + $0");
  await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
  const payouts = page.getByLabel("Hypothetical position payouts");
  await expect(payouts).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Jupiter DOWN", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(payouts.locator("dt")).toHaveText(["Your Jupiter Forecast DOWN", "Your Polymarket UP"]);
  await expect(payouts.locator("dd")).toHaveText(["Would pay $0", "Would pay $0"]);
  const exportLink = window.getByRole("link", { name: "Open receipt JSON" });
  await expect(exportLink).toHaveAttribute("href", exactJson);
  // Like the other ↗ links, the JSON opens in a new tab and leaves the comparison in place.
  await expect(exportLink).toHaveAttribute("target", "_blank");
  await window.getByRole("link", { name: "Open receipt link", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(exportLink).toBeFocused();
  const [tab, request] = await Promise.all([
    page.waitForEvent("popup"),
    page.context().waitForEvent("request", { predicate: item =>
      new URL(item.url()).pathname === "/api/forecast/receipt" && item.isNavigationRequest() }),
    page.keyboard.press("Enter"),
  ]);
  expect(request.method()).toBe("GET");
  expect(request.frame().page()).toBe(tab);
  await expect(page).toHaveURL(/\/compare\?side=DOWN#opposing-positions$/);
  await tab.close();
});

test("opens the current BTC comparison from the walkthrough by keyboard", async ({ page }) => {
  await page.goto("/walkthrough");
  const live = page.getByRole("link", { name: "Open live BTC window", exact: true });
  await expect(live).toHaveAttribute("href", "/compare?live=1", { timeout: 3_000 });
  await live.focus();
  await expect(live).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Open the $0 + $0 receipt", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Open the recorded live window", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: predictAction, exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Aftline product walkthrough")).toBeFocused();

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

test("opens the wallet-free PREDICT replay and receipts by keyboard without JavaScript", async ({ page }) => {
  await page.goto("/walkthrough");
  const replay = page.getByRole("link", { name: predictAction, exact: true });
  await expect(replay).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.getByRole("link", { name: /Replay.*PREDICT/ })).toHaveCount(1);
  const payout = page.getByRole("region", { name: "Devnet trade and payout" });
  await expect(payout.getByRole("link")).toHaveCount(3);
  await expect(payout.getByRole("link", { name: "PREDICT trade" })).toBeVisible();
  await expect(payout.getByRole("link", { name: "Settlement receipt" })).toBeVisible();
  await expect(payout.getByRole("link", { name: "PREDICT payout" })).toBeVisible();

  await page.getByRole("link", { name: "Open the recorded live window", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(replay).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/try$/);
  await expect(page.getByRole("heading", { name: "Try a real market" })).toBeVisible();
  await expect(page.locator("noscript p").filter({ hasText: "The interactive replay requires JavaScript." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Solana transaction count receipt" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Coinbase SOL/USD receipt" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Connect wallet/i })).toHaveCount(0);
});

test.describe("interactive walkthrough replay", () => {
  test.use({ javaScriptEnabled: true });

  test("checks both PREDICT outcomes by keyboard from the walkthrough", async ({ page }) => {
    await page.goto("/walkthrough");
    const replay = page.getByRole("link", { name: predictAction, exact: true });
    await replay.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/try$/);
    const proposal = page.getByRole("region", { name: "Propose an outcome" });
    await proposal.getByRole("button", { name: "YES", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(proposal.getByRole("heading", { name: "Blocked before signing" })).toBeVisible();
    await proposal.getByRole("button", { name: "NO", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(proposal.getByRole("heading", { name: "Matches the rule" })).toBeVisible();
    await expect(proposal.getByRole("link", { name: "Verify the finalized receipt" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Connect wallet/i })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});

test("writes the three verification steps as one real ordered list", async ({ page }) => {
  await page.goto("/walkthrough");
  const section = page.getByRole("region", { name: "How Aftline verifies Jupiter on Solana" });
  const list = section.locator("ol");
  await expect(list).toHaveCount(1);
  // No attribute moves the numbering off its default of 1, 2, 3; the digits themselves come from a list-style.
  expect(await list.evaluate(element =>
    ["start", "reversed", "type"].map(name => element.getAttribute(name)))).toEqual([null, null, null]);
  await expect(list.locator(":scope > li")).toHaveText([
    "Read the finalized opening and closing transactions and match the Jupiter instructions to the market account.",
    "Check the successful Chainlink verifier call, the BTC/USD feed, and the time boundary in both reports.",
    "Recalculate the outcome and check the recorded payout in the finalized market account or the issuer’s settlement event after the account is compacted.",
  ]);
  await expect(list.locator("li")).toHaveCount(3);
  await expect(list).toHaveCSS("list-style-type", "decimal");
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
  await expect(page.getByRole("link", { name: "Open the $0 + $0 receipt" }))
    .toHaveAttribute("href", "/compare?side=DOWN#opposing-positions");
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
