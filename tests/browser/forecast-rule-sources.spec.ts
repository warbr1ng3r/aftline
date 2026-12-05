import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });

test("distinguishes the native venue links without their surrounding headings", async ({ page }) => {
  await page.goto("/compare?side=DOWN");
  for (const [venue, href] of [
    ["Jupiter Forecast", "https://jup.ag/prediction/BISON-Dh5J4WwvwoS9qDsG5Jed2stCPuffYccj3YjvLqSEgVcr"],
    ["Polymarket", "https://polymarket.com/event/btc-updown-15m-1796314500"],
  ]) {
    const link = page.getByRole("link", { name: `Open market on ${venue}`, exact: true });
    await expect(link).toHaveAttribute("href", href, { timeout: 3_000 });
    await expect(link).toHaveText("Open market ↗");
  }
});

test("opens both official pricing references by keyboard from a saved comparison", async ({ page }) => {
  await page.goto("/compare?side=DOWN");
  const rules = page.getByRole("region", { name: "Settlement rules" });
  const jupiter = rules.getByRole("link", { name: "Jupiter Forecast rules" });
  const polymarket = rules.getByRole("link", { name: "Polymarket TWAP docs" });
  await expect(rules.getByText("Chainlink BTC/USD spot")).toBeVisible();
  await expect(rules.getByText("Trailing 60-second average", { exact: true })).toBeVisible();
  await expect(jupiter).toHaveAttribute("href", "https://developers.jup.ag/docs/prediction/forecast#markets");
  await expect(polymarket).toHaveAttribute("href", "https://docs.polymarket.com/market-data/realtime-data#twap-prices");

  const context = page.context();
  await context.route(url => ["developers.jup.ag", "docs.polymarket.com"].includes(url.hostname), route =>
    route.fulfill({ contentType: "text/html", body: "<title>Official documentation</title>" }));
  await jupiter.focus();
  await expect(jupiter).toBeFocused();
  for (const link of [jupiter, polymarket]) {
    await expect(link).toBeFocused();
    const [opened] = await Promise.all([page.waitForEvent("popup"), page.keyboard.press("Enter")]);
    await opened.waitForURL((await link.getAttribute("href"))!);
    await opened.close();
    await page.keyboard.press("Tab");
  }

  await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
  await expect(page.getByRole("link", { name: "See settlement rules" })).toHaveCount(0);
  await expect(page.getByText("0 of your 2 positions pay out")).toBeVisible();
  await expect(page.getByTestId("combined-payout")).toContainText("$0 + $0");
  await expect(page.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});


test("returns to the live settlement rules from a shared position without JavaScript", async ({ page, request }) => {
  test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated live market fixture");
  await page.setViewportSize({ width: 320, height: 568 });
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No local port available");
  listener.close();
  await once(listener, "close");
  const temporary = await mkdtemp(join(tmpdir(), "aftline-live-rule-anchor-"));
  const published = join(temporary, "published");
  await writeFile(published, "rule-recovered");
  const base = `http://127.0.0.1:${address.port}`;
  const server = spawn(process.execPath, ["--require", "./tests/browser/fixtures/forecast-import-recovery.cjs",
    "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(address.port)],
  { env: { ...process.env, AFTLINE_TEST_MARKET_PUBLISHED_FILE: published }, stdio: "inherit" });
  const closed = once(server, "close");
  try {
    await expect.poll(async () => (await request.get(`${base}/compare?live=1`, { maxRedirects: 0 })
      .catch(() => undefined))?.status()).toBe(307);
    const market = "https://polymarket.com/event/btc-updown-15m-1796325300";
    const importPath = `/compare?${new URLSearchParams({ market, side: "UP" })}`;
    await page.goto(`${base}${importPath}#opposing-positions`);
    await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("Live window");
    const choices = page.getByRole("group", { name: "Select your Jupiter Forecast side" });
    const up = choices.getByRole("button", { name: "Jupiter UP" });
    const down = choices.getByRole("button", { name: "Jupiter DOWN" });
    const ruleHeading = page.getByRole("heading", { name: "Settlement rules", exact: true });
    const rules = page.getByRole("region", { name: "Settlement rules" });
    await expect(up).toBeInViewport();
    await expect(up).toHaveAttribute("aria-pressed", "true");
    await expect(ruleHeading).not.toBeInViewport();
    const link = page.getByRole("link", { name: "See settlement rules" });
    await expect(link).toHaveAttribute("href", "#rule-comparison", { timeout: 3_000 });
    const share = page.getByRole("link", { name: "Open comparison link" });
    await expect(share).toHaveAttribute("href", `${importPath}#opposing-positions`);
    let navigations = 0;
    page.on("request", request => { if (request.isNavigationRequest()) navigations++; });
    await down.focus();
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`${base}${importPath}#rule-comparison`);
    await expect(ruleHeading).toBeInViewport();
    await expect(rules.getByText("Chainlink BTC/USD spot")).toBeInViewport();
    await expect(rules.getByText("Trailing 60-second average", { exact: true })).toBeInViewport();
    await expect(up).toHaveAttribute("aria-pressed", "true");
    await expect(share).toHaveAttribute("href", `${importPath}#opposing-positions`);
    expect(navigations).toBe(0);
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);
  } finally {
    server.kill();
    await closed;
    await rm(temporary, { recursive: true, force: true });
  }
});
