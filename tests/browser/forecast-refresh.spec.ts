import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
    await expect(matchedWindow).toContainText("Awaiting proof");
    await expect(page.getByText("Proof temporarily unavailable")).toHaveCount(2);
    await expect(page.getByTestId("combined-payout")).toHaveCount(0);
    const position = page.getByRole("button", { name: "Jupiter UP", exact: true });
    await position.click();
    await expect(position).toHaveAttribute("aria-pressed", "true");

    await page.clock.runFor(12_000);
    await expect.poll(() => refreshes).toBe(1);
    await page.clock.runFor(25_000);
    expect(refreshes).toBe(1);

    await rm(outage);
    slowRead.resolve();
    // Let the pending read report its result through the real app and mainnet RPCs.
    await expect(matchedWindow).toContainText("Payouts verified", { timeout: 35_000 });
    await expect(page.getByText("Matches finalized payout")).toHaveCount(2);
    await expect(position).toHaveAttribute("aria-pressed", "true");
  } finally {
    slowRead.resolve();
  }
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

test("keeps a position changed after opening a shared link through a manual proof refresh", async ({ page, settlementServer }) => {
  const { base, outage } = settlementServer;
  await page.setViewportSize({ width: 320, height: 800 });
  await page.clock.install({ time: new Date("2026-12-03T16:30:01Z") });
  const url = `${base}/compare?recheck=1&side=DOWN`;
  await page.goto(url);

  const up = page.getByRole("button", { name: "Jupiter UP", exact: true });
  const down = page.getByRole("button", { name: "Jupiter DOWN", exact: true });
  await expect(down).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Awaiting proof", { exact: true })).toBeVisible();
  await up.click();
  await expect(up).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await rm(outage);
  const [refreshed] = await Promise.all([
    page.waitForRequest(isRecheckRefresh, { timeout: 5_000 }),
    page.getByRole("link", { name: "Refresh finalized proofs" }).click(),
  ]);
  expect(new URL(refreshed.url()).searchParams.get("side")).toBe("UP");
  await expect(page.getByText("Payouts verified", { exact: true })).toBeVisible({ timeout: 35_000 });
  await expect(up).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("2 of 2 positions pay out")).toBeVisible();
  expect(page.url()).toBe(`${base}/compare?recheck=1&side=UP`);
});

test("rechecks a journal window through finalized records while market and history indexes are unavailable", async ({ page, settlementServer }) => {
  const { base, outage } = settlementServer;
  await writeFile(`${outage}.indexes`, "");
  await rm(outage);
  await page.goto(`${base}/evidence`);
  await page.getByRole("rowheader").filter({ hasText: "11:30–11:45" }).getByRole("link", { name: "Recheck" }).click();
  await expect(page.getByText("Matches finalized payout")).toHaveCount(2);
  await expect(page.getByTestId("combined-payout")).toContainText("Jupiter UP and Polymarket DOWN would both pay zero");

  const jupiter = page.getByRole("region", { name: "Jupiter Forecast" });
  const polymarket = page.getByRole("region", { name: "Polymarket" });
  await page.getByLabel("Jupiter settlement signature").fill(windows[0].jupiter.settlementTransaction);
  await page.getByRole("button", { name: "Check Jupiter transaction" }).click();
  await expect(jupiter.getByRole("alert")).toContainText("This transaction belongs to a different Jupiter Forecast market.");
  await expect(polymarket.getByText("Matches finalized payout")).toBeVisible();

  await page.getByLabel("Polymarket payout hash").fill(windows[0].polymarket.settlementTransaction);
  await page.getByRole("button", { name: "Check Polymarket transaction" }).click();
  await expect(polymarket.getByRole("alert")).toContainText("This transaction belongs to a different Polymarket condition.");
  await expect(jupiter.getByText("Matches finalized payout")).toBeVisible();
});
