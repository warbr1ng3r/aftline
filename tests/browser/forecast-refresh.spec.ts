import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test as browserTest, type Request } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };

async function localPort() {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No local port available");
  listener.close();
  await once(listener, "close");
  return address.port;
}

function isRecheckRefresh(request: Request) {
  const headers = request.headers();
  return headers.rsc === "1" && !headers["next-router-prefetch"] &&
    new URL(request.url()).searchParams.get("recheck") === "1";
}

const test = browserTest.extend<{ settlementServer: { base: string; outage: string } }>({
  settlementServer: async ({ request }, use) => {
    const port = await localPort();
    const directory = await mkdtemp(join(tmpdir(), "aftline-forecast-outage-"));
    const outage = join(directory, "offline");
    await writeFile(outage, "");
    const base = `http://127.0.0.1:${port}`;
    const server = spawn(process.execPath, [
      "--require", "./tests/browser/fixtures/forecast-outage.cjs",
      "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port),
    ], { env: { ...process.env, AFTLINE_TEST_OUTAGE_FILE: outage }, stdio: "inherit" });
    const closed = once(server, "close");
    try {
      await expect.poll(async () => (await request.get(base).catch(() => undefined))?.ok()).toBe(true);
      await use({ base, outage });
    } finally {
      server.kill();
      await closed;
      await rm(directory, { recursive: true, force: true });
    }
  },
});

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated local server for the RPC outage");

test("holds one refresh during a slow settlement read and recovers with positions intact", async ({ page, settlementServer }) => {
  const { base, outage } = settlementServer;
  const slowRead = Promise.withResolvers<void>();
  let refreshes = 0;

  try {
    await page.clock.install({ time: new Date("2026-12-03T16:30:01Z") });
    await page.route(/\/compare\?/, async route => {
      if (!isRecheckRefresh(route.request())) return route.continue();
      refreshes++;
      await slowRead.promise;
      await route.continue();
    });
    await page.goto(`${base}/compare?recheck=1`);

    const matchedWindow = page.getByRole("region", { name: "Matched UTC window" });
    const status = matchedWindow.getByRole("status");
    await expect(status).toHaveText("Awaiting proof", { timeout: 3_000 });
    const liveRegion = await status.elementHandle();
    await expect(page.getByText("Proof temporarily unavailable")).toHaveCount(2);
    await expect(page.getByTestId("combined-payout")).toHaveCount(0);
    const position = page.getByRole("button", { name: "Jupiter UP", exact: true });
    await position.click();
    await expect(position).toHaveAttribute("aria-pressed", "true");
    const risk = page.getByRole("region", { name: "Position risk" });
    await risk.getByRole("button", { name: "Try example amounts" }).click();
    const observed = risk.getByRole("row").filter({ hasText: "Verified outcome" });
    await expect(observed).toHaveCount(0);

    await page.clock.runFor(12_000);
    await expect.poll(() => refreshes).toBe(1);
    await page.clock.runFor(25_000);
    expect(refreshes).toBe(1);

    await rm(outage);
    slowRead.resolve();
    // Let the pending read report its result through the real app and mainnet RPCs.
    await expect(status).toHaveText("Payouts verified", { timeout: 35_000 });
    expect(await liveRegion.textContent()).toBe("Payouts verified");
    await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
    await expect(position).toHaveAttribute("aria-pressed", "true");
    await expect(observed.getByRole("cell")).toHaveText(["$200.00", "+$98.00"]);
  } finally {
    slowRead.resolve();
  }
});

test("shows the independently verified position and keeps its selection through the other venue's recovery", async ({ page, settlementServer }) => {
  const { base, outage } = settlementServer;
  await page.setViewportSize({ width: 320, height: 800 });
  await writeFile(`${outage}.polygon`, "");
  await rm(outage);
  const entry = windows.find(window => window.opensAt === 1796314500)!;
  const market = `https://jup.ag/prediction/BISON-${entry.jupiter.market}`;
  await page.goto(`${base}/compare?${new URLSearchParams({ market, recheck: "1", side: "DOWN" })}`);

  const jupiter = page.getByRole("region", { name: "Jupiter Forecast" });
  const polymarket = page.getByRole("region", { name: "Polymarket" });
  await expect(jupiter.getByText("Matches the payout recorded on-chain")).toBeVisible();
  await expect(jupiter.getByText("+$15.49", { exact: true })).toBeVisible();
  await expect(polymarket.getByRole("alert")).toContainText("Proof temporarily unavailable");
  await expect(polymarket.getByText("Price change", { exact: true })).toHaveCount(0);
  const payouts = page.getByLabel("Hypothetical position payouts");
  await expect(payouts.locator("dd")).toHaveText(["Would pay $0", "Payout proof unavailable"]);
  await expect(page.getByText(/of your 2 positions pay out/)).toHaveCount(0);
  await expect(page.getByTestId("combined-payout")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Copy market link" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);

  const up = page.getByRole("button", { name: "Jupiter UP", exact: true });
  await up.focus();
  await page.keyboard.press("Enter");
  await expect(up).toBeFocused();
  await expect(payouts.locator("dd")).toHaveText(["Would pay out", "Payout proof unavailable"]);
  await expect(payouts).toBeInViewport();
  // locator.evaluateAll() runs its selector engines in the page's JS world. Reading an ARIA element
  // reflection property there, after the role and label engines above read it in the isolated world,
  // kills the content process on Firefox 157-159 (Bugzilla 2090055). Measure the same dt descendants of
  // the same accessible-name locator from the isolated world instead.
  expect(await payouts.evaluate(list => [...list.querySelectorAll("dt")]
    .every(label => label.scrollWidth <= label.clientWidth))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await rm(`${outage}.polygon`);
  await page.getByRole("button", { name: "Refresh finalized proofs" }).click();
  await expect(payouts.locator("dd")).toHaveText(["Would pay out", "Would pay out"]);
  await expect(polymarket.getByText("−$13.58", { exact: true })).toBeVisible();
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();
  await expect(page.getByTestId("combined-payout")).toBeVisible();
  await expect(up).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Copy receipt link" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open receipt JSON" })).toBeVisible();

  await page.getByLabel("Polymarket payout hash").fill(windows[0].polymarket.settlementTransaction);
  await page.getByLabel("Polymarket payout hash").press("Enter");
  await expect(polymarket.getByRole("alert"))
    .toContainText("This transaction belongs to a different Polymarket condition.");
  await expect(polymarket.getByText("Price change", { exact: true })).toHaveCount(0);
  await expect(payouts.locator("dd")).toHaveText(["Would pay out", "Payout proof rejected"]);
  await expect(page.getByText(/of your 2 positions pay out/)).toHaveCount(0);
  await expect(page.getByTestId("combined-payout")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);

  const next = windows.find(window => window.opensAt === entry.opensAt + 900)!;
  const nextMarket = `https://jup.ag/prediction/BISON-${next.jupiter.market}`;
  await page.goto(`${base}/compare?${new URLSearchParams({ market: nextMarket, recheck: "1", side: "UP" })}`);
  await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("Live window");
  await expect(page.getByText("Price change", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
  await expect(payouts).toHaveCount(0);
  await expect(page.getByText(/of your 2 positions pay out/)).toHaveCount(0);
});

test("rechecks an unverified window when its tab returns after the polling deadline", async ({ page, settlementServer }) => {
  const { base, outage } = settlementServer;
  await page.clock.install({ time: new Date("2026-12-03T16:30:01Z") });
  let refreshes = 0;
  await page.route(/\/compare\?/, async route => {
    if (isRecheckRefresh(route.request())) refreshes++;
    await route.continue();
  });
  await page.goto(`${base}/compare?recheck=1`);

  const matchedWindow = page.getByRole("region", { name: "Matched UTC window" });
  await expect(matchedWindow).toContainText("Awaiting proof");
  const position = page.getByRole("button", { name: "Jupiter UP", exact: true });
  await position.click();
  await expect(position).toHaveAttribute("aria-pressed", "true");

  const setVisibility = (value: DocumentVisibilityState) => page.evaluate(state => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
  await setVisibility("hidden");
  await page.clock.fastForward(310_000);
  expect(refreshes).toBe(0);

  await rm(outage);
  await setVisibility("visible");
  await expect.poll(() => refreshes, { timeout: 2_000 }).toBe(1);
  await expect(matchedWindow).toContainText("Payouts verified", { timeout: 35_000 });
  await expect(position).toHaveAttribute("aria-pressed", "true");
  await page.clock.fastForward(310_000);
  expect(refreshes).toBe(1);
});

test("keeps checking a just-closed window when the device clock is ahead", async ({ page, settlementServer }) => {
  const { base, outage } = settlementServer;
  await page.clock.install({ time: new Date("2026-12-03T18:30:01Z") });
  await page.goto(`${base}/compare?recheck=1&side=UP`);

  const matchedWindow = page.getByRole("region", { name: "Matched UTC window" });
  await expect(matchedWindow).toContainText("Awaiting proof");
  await expect(page.getByText("Proof temporarily unavailable")).toHaveCount(2);
  await rm(outage);
  const refreshed = page.waitForRequest(isRecheckRefresh, { timeout: 4_000 });
  await page.clock.runFor(12_000);
  await refreshed;

  await expect(matchedWindow).toContainText("Payouts verified", { timeout: 35_000 });
  await expect(page.getByRole("button", { name: "Jupiter UP", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("waits for the RPC retry hint through timers and visibility changes before verifying both payouts", async ({ page, settlementServer }) => {
  const { base, outage } = settlementServer;
  const throttle = `${outage}.throttle`;
  await writeFile(throttle, "35");
  await rm(outage);
  const initialTime = Date.parse("2026-12-03T18:30:01Z");
  await page.clock.install({ time: new Date(initialTime) });
  await page.clock.pauseAt(new Date(initialTime + 200));
  const refreshes: Request[] = [];
  page.on("request", request => { if (isRecheckRefresh(request)) refreshes.push(request); });
  await page.goto(`${base}/compare?recheck=1&side=DOWN`);

  const window = page.getByRole("region", { name: "Matched UTC window" });
  const position = page.getByRole("button", { name: "Jupiter DOWN", exact: true });
  await expect(window).toContainText("Awaiting proof");
  await expect(page.getByRole("region", { name: "Jupiter Forecast" }).getByRole("alert")).toContainText("Try again in 35 seconds");
  await expect(page.getByRole("region", { name: "Polymarket" }).getByText("Matches the payout recorded on-chain")).toBeVisible();
  await expect(page.getByTestId("combined-payout")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Refresh finalized proofs" })).toBeVisible();
  await expect(position).toHaveAttribute("aria-pressed", "true");

  await page.clock.runFor(12_200);
  expect(refreshes).toHaveLength(0);
  const setVisibility = (value: DocumentVisibilityState) => page.evaluate(state => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
  await setVisibility("hidden");
  await page.clock.runFor(10_000);
  await setVisibility("visible");
  await page.clock.runFor(12_000);
  expect(refreshes).toHaveLength(0);

  await rm(throttle);
  const resumed = page.waitForRequest(isRecheckRefresh, { timeout: 4_000 });
  await page.clock.runFor(1_500);
  await resumed;
  await expect(window).toContainText("Payouts verified", { timeout: 35_000 });
  await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
  await expect(position).toHaveAttribute("aria-pressed", "true");
  expect(refreshes).toHaveLength(1);
});

test("keeps a changed position on manual proof refresh while a long retry hint outlasts the polling window", async ({ page, settlementServer }) => {
  const { base, outage } = settlementServer;
  const throttle = `${outage}.throttle`;
  await writeFile(throttle, "360");
  await rm(outage);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.clock.install({ time: new Date("2026-12-03T16:30:01Z") });
  const url = `${base}/compare?recheck=1&side=DOWN`;
  const refreshes: Request[] = [];
  page.on("request", request => { if (isRecheckRefresh(request)) refreshes.push(request); });
  await page.goto(url);

  const up = page.getByRole("button", { name: "Jupiter UP", exact: true });
  const down = page.getByRole("button", { name: "Jupiter DOWN", exact: true });
  await expect(down).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Awaiting proof", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Jupiter Forecast" }).getByRole("alert")).toContainText("Try again in 360 seconds");
  await up.click();
  await expect(up).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  const setVisibility = (value: DocumentVisibilityState) => page.evaluate(state => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
  await setVisibility("hidden");
  await page.clock.fastForward(310_000);
  await setVisibility("visible");
  expect(refreshes).toHaveLength(0);

  await rm(throttle);
  const [refreshed] = await Promise.all([
    page.waitForRequest(isRecheckRefresh, { timeout: 5_000 }),
    page.getByRole("button", { name: "Refresh finalized proofs" }).click(),
  ]);
  expect(new URL(refreshed.url()).searchParams.get("side")).toBe("UP");
  await expect(page.getByText("Payouts verified", { exact: true })).toBeVisible({ timeout: 35_000 });
  await expect(up).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();
  expect(page.url()).toBe(`${base}/compare?recheck=1&side=UP`);
});

test("returns focus from the obsolete copy fallback and clears stale feedback when the receipt is verified", async ({ page, settlementServer }) => {
  const { base, outage } = settlementServer;
  await page.setViewportSize({ width: 320, height: 800 });
  await page.clock.install({ time: new Date("2026-12-03T16:30:01Z") });
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (target: string) => {
      const params = new URL(target).searchParams;
      if (!params.has("side")) throw new Error("Clipboard blocked");
      if (params.get("side") === "DOWN" && params.has("receipt")) {
        await new Promise<void>((_, reject) => {
          window.addEventListener("reject-delayed-copy", () => reject(new Error("Clipboard blocked")), { once: true });
        });
      }
    } },
  }));
  const entry = windows.find(window => window.opensAt === 1796314500)!;
  const market = `https://jup.ag/prediction/BISON-${entry.jupiter.market}`;
  await page.goto(`${base}/compare?${new URLSearchParams({ market, recheck: "1", side: "DOWN" })}`);

  const matchedWindow = page.getByRole("region", { name: "Matched UTC window" });
  await expect(matchedWindow).toContainText("Awaiting proof");
  const positions = page.locator(".position-check");
  const comparisonCopy = positions.getByRole("button", { name: "Copy comparison link" });
  await comparisonCopy.click();
  await expect(positions.getByRole("button", { name: "Link copied" })).toBeVisible();

  const copy = matchedWindow.getByRole("button", { name: "Copy market link" });
  await copy.focus();
  await page.keyboard.press("Enter");
  const originalButton = await copy.elementHandle();
  const marketFallback = matchedWindow.getByRole("textbox", { name: "Copy this market URL" });
  await expect(marketFallback).toBeVisible();
  await marketFallback.focus();
  expect(new URL(await marketFallback.inputValue()).searchParams.has("receipt")).toBe(false);

  await rm(outage);
  await page.clock.runFor(12_000);
  await expect(matchedWindow).toContainText("Payouts verified", { timeout: 35_000 });
  const receiptCopy = matchedWindow.getByRole("button", { name: "Copy receipt link" });
  await expect(receiptCopy).toBeFocused({ timeout: 3_000 });
  expect(await receiptCopy.evaluate((button, previous) => button === previous, originalButton)).toBe(true);
  await expect(marketFallback).toHaveCount(0);
  await expect(comparisonCopy).toBeVisible();

  await page.keyboard.press("Enter");
  const receiptFallback = matchedWindow.getByRole("textbox", { name: "Copy this receipt URL" });
  await expect(receiptFallback).toBeVisible();
  await expect(receiptFallback).toBeFocused();
  const pinned = new URL(await receiptFallback.inputValue());
  expect(pinned.searchParams.get("receipt")?.split(",")).toHaveLength(4);
  expect(pinned.searchParams.get("market")).toBe(market);
  expect(pinned.searchParams.has("side")).toBe(false);

  await comparisonCopy.click();
  await positions.getByRole("button", { name: "Jupiter UP", exact: true }).click();
  await comparisonCopy.click();
  await expect(positions.getByRole("button", { name: "Link copied" })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("reject-delayed-copy")));
  await page.clock.runFor(64);
  await expect(positions.getByRole("button", { name: "Link copied" })).toBeVisible();
  await expect(positions.getByRole("textbox", { name: "Copy this comparison URL" })).toHaveCount(0);
});

test("imports both links for a verified journal window with market and history indexes offline", async ({ page, settlementServer }) => {
  const { base, outage } = settlementServer;
  const lookups = `${outage}.lookups`;
  await writeFile(lookups, "");
  await writeFile(`${outage}.indexes`, "");
  await rm(outage);
  const archived = windows.find(window => window.opensAt === 1796297400)!;
  const jupiterLink = `https://jup.ag/prediction/BISON-${archived.jupiter.market}`;
  const polymarketLink = (opensAt: number) => `https://polymarket.com/event/btc-updown-15m-${opensAt}`;
  const compare = (params: Record<string, string>) => `${base}/compare?${new URLSearchParams(params)}`;
  const matchedWindow = page.getByRole("region", { name: "Matched UTC window" });
  await page.goto(`${base}/compare`);
  for (const market of [jupiterLink, polymarketLink(archived.opensAt)]) {
    await page.getByLabel("Market link").fill(market);
    await page.getByRole("button", { name: "Find matching market" }).click();
    await expect(page).toHaveURL(compare({ market }));
    await expect(matchedWindow).toContainText("11:30–11:45");
    await expect(matchedWindow).toContainText("Payouts verified");
    await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
    await expect(page.getByTestId("combined-payout")).toContainText("Jupiter UP + Polymarket DOWN would both pay:");
    await expect(page.getByRole("link", { name: /Closing price and outcome transaction/ })).toHaveAttribute("href",
      `https://explorer.solana.com/tx/${archived.jupiter.settlementTransaction}`);
    await expect(page.getByRole("link", { name: /Payout transaction/ })).toHaveAttribute("href",
      `https://polygon.blockscout.com/tx/${archived.polymarket.settlementTransaction}`);
  }

  await page.goto(compare({ market: jupiterLink, polymarket: windows[0].polymarket.settlementTransaction }));
  await expect(page.getByRole("region", { name: "Polymarket" }).getByRole("alert"))
    .toContainText("This transaction belongs to a different Polymarket condition.");
  await expect(matchedWindow).toContainText("Proof rejected");

  await page.goto(compare({ market: polymarketLink(archived.opensAt + 1) }));
  await expect(page.getByText("The Polymarket link does not start on a UTC quarter hour.")).toBeVisible();
  await expect(matchedWindow).toHaveCount(0);

  await page.goto(compare({ market: `${jupiterLink}?market=${windows[0].jupiter.market}` }));
  await expect(page.getByText("Paste a Jupiter Forecast market link or an international Polymarket BTC 15-minute link.")).toBeVisible();
  await expect(matchedWindow).toHaveCount(0);
  expect(await readFile(lookups, "utf8")).toBe("");

  // The fixture clock is near 16:30 UTC, before the last journal window closes.
  for (const opensAt of [windows[0].opensAt - 900, windows.at(-1)!.opensAt]) {
    await page.goto(compare({ market: polymarketLink(opensAt) }));
    await expect(page.getByRole("alert").filter({ hasText: "temporarily unavailable" })).toBeVisible();
    await expect(matchedWindow).toHaveCount(0);
    expect(await readFile(lookups, "utf8")).toContain(`gamma-api.polymarket.com/markets/slug/btc-updown-15m-${opensAt}`);
  }
});

test("rechecks a journal window through finalized records while market and history indexes are unavailable", async ({ page, settlementServer }) => {
  const { base, outage } = settlementServer;
  await writeFile(`${outage}.indexes`, "");
  await rm(outage);
  await page.goto(`${base}/evidence`);
  await page.getByRole("rowheader").filter({ hasText: "11:30–11:45" }).getByRole("link", { name: "Recheck" }).click();
  await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
  await expect(page.getByTestId("combined-payout")).toContainText("Your choice, Jupiter UP + Polymarket DOWN, would both pay:");

  const jupiter = page.getByRole("region", { name: "Jupiter Forecast" });
  const polymarket = page.getByRole("region", { name: "Polymarket" });
  const payouts = page.getByLabel("Hypothetical position payouts").locator("dd");
  await expect(payouts).toHaveText(["Would pay $0", "Would pay $0"]);
  await page.getByLabel("Jupiter settlement signature").fill(windows[0].jupiter.settlementTransaction);
  await page.getByRole("button", { name: "Check Jupiter transaction" }).click();
  await expect(jupiter.getByRole("alert")).toContainText("This transaction belongs to a different Jupiter Forecast market.");
  await expect(polymarket.getByText("Matches the payout recorded on-chain")).toBeVisible();
  await expect(payouts).toHaveText(["Payout proof rejected", "Would pay $0"]);

  await page.getByLabel("Polymarket payout hash").fill(windows[0].polymarket.settlementTransaction);
  await page.getByRole("button", { name: "Check Polymarket transaction" }).click();
  await expect(polymarket.getByRole("alert")).toContainText("This transaction belongs to a different Polymarket condition.");
  await expect(jupiter.getByText("Matches the payout recorded on-chain")).toBeVisible();
  await expect(payouts).toHaveText(["Would pay $0", "Payout proof rejected"]);
});
