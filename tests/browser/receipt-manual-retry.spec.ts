import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Request } from "@playwright/test";

type ReceiptClockWindow = Window & { scheduledReceiptDelays?: number[] };

test.use({ viewport: { width: 320, height: 800 } });
test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated server for receipt outages");

test("keeps receipt retries available and respects the source delay before rechecking", async ({ browser, browserName, page, request }) => {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  listener.close();
  await once(listener, "close");
  if (!address || typeof address === "string") throw new Error("No local port available");
  const directory = await mkdtemp(join(tmpdir(), "aftline-receipt-outage-"));
  const outage = join(directory, "mode");
  await writeFile(outage, "pending");
  const base = `http://127.0.0.1:${address.port}`;
  const server = spawn(process.execPath, [
    "--require", "./tests/browser/fixtures/receipt-outage.cjs",
    "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(address.port),
  ], {
    env: { ...process.env, AFTLINE_RECEIPT_OUTAGE_FILE: outage, PREDICT_DEVNET_RPC_URL: "https://api.devnet.solana.com" },
    stdio: "inherit",
  });
  const closed = once(server, "close");

  try {
    await expect.poll(async () => (await request.get(base).catch(() => undefined))?.ok()).toBe(true);
    const signature = "3SVv91fUVVN2Se5MMpuMq5oLYunKaDm1LNqxktmpCuRcr89wPNDZDdSWVE2fbwwanof6GSF4sBLugf9y4ZefXAYE";
    const path = `/receipts/${signature}`;
    const url = `${base}${path}`;
    const initialTime = Date.parse("2026-12-03T22:00:00Z");
    const refreshes: Request[] = [];
    page.on("request", request => {
      if (request.headers().rsc === "1" && new URL(request.url()).pathname === path) refreshes.push(request);
    });

    function waitForRetryTimer(delay: number) {
      // The response can finish before React commits and schedules the next retry.
      return expect.poll(() => page.evaluate(() => (window as ReceiptClockWindow).scheduledReceiptDelays)).toContain(delay);
    }

    async function exhaustRefreshes() {
      for (const [index, delay] of [2_000, 4_000, 8_000].entries()) {
        await waitForRetryTimer(delay);
        await page.clock.runFor(delay + 200);
        await expect.poll(() => refreshes.length).toBe(index + 1);
        const response = await refreshes[index].response();
        await response?.finished();
      }
      await page.clock.runFor(30_000);
      expect(refreshes).toHaveLength(3);
      refreshes.length = 0;
    }

    await page.clock.install({ time: new Date(initialTime) });
    await page.clock.pauseAt(new Date(initialTime + 200));
    await page.addInitScript(() => {
      const receiptWindow: ReceiptClockWindow = window;
      const delays: number[] = [];
      receiptWindow.scheduledReceiptDelays = delays;
      const schedule = receiptWindow.setTimeout;
      receiptWindow.setTimeout = (handler, delay, ...args) => {
        if (typeof delay === "number") delays.push(delay);
        return schedule(handler, delay, ...args);
      };
    });
    await page.goto(url);
    await expect(page.getByRole("heading", { name: "Receipt pending" })).toBeVisible();
    await exhaustRefreshes();
    const retry = page.getByRole("link", { name: "Retry this receipt" });
    await expect(retry).toHaveAttribute("href", path);

    await writeFile(outage, "source");
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(url);
    await expect(page.getByText("Finalized on Solana")).toBeVisible();
    await expect(page.getByText(/Waiting for the source to return data/)).toBeVisible();
    await exhaustRefreshes();
    await expect(retry).toHaveAttribute("href", path);
    await expect(page.getByText("Finalized on Solana")).toBeVisible();

    const receiver = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 280, height: 800 } });
    try {
      const reopened = await receiver.newPage();
      await reopened.goto(url);
      await reopened.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Receipts" }).focus();
      await reopened.keyboard.press("Tab");
      const share = reopened.getByRole("link", { name: "Open receipt link", exact: true });
      await expect(share).toHaveAttribute("href", path);
      await expect(share).toBeFocused();
      await reopened.keyboard.press("Tab");
      await expect(reopened.getByRole("link", { name: "Retry this receipt" })).toBeFocused();
      await reopened.keyboard.press("Tab");
      await expect(reopened.getByRole("link", { name: "Inspect the published source" })).toBeFocused();
    } finally {
      await receiver.close();
    }

    await writeFile(outage, "throttled");
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(url);
    await expect(page.getByText("Finalized on Solana")).toBeVisible();
    await expect(page.getByText(/Waiting for the source to return data/)).toBeVisible();
    await waitForRetryTimer(10_000);
    await page.clock.runFor(9_000);

    const api = `${base}/api${path}`;
    const limited = await request.get(api);
    expect(limited.status()).toBe(200);
    expect(refreshes).toHaveLength(0);
    expect(await limited.json()).toMatchObject({
      kind: "price", signature, slot: "528724364", sourceCheck: "unavailable", sourceRetryAfter: 10,
      observation: { outcome: "NO", evidence: { candleStart: 1796228820, close: "72.05" } },
    });

    await writeFile(outage, "conflict");
    const conflict = await request.get(api);
    expect(conflict.status()).toBe(422);
    expect(await conflict.json()).toEqual({ error: "The signed price conflicts with the published Coinbase candle." });

    const delayedReader = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 280, height: 800 } });
    try {
      await writeFile(outage, "throttled");
      const reopened = await delayedReader.newPage();
      expect((await reopened.goto(url))?.status()).toBe(200);
      const notice = reopened.getByText(/^The signed evidence is available\./);
      await expect(notice).toContainText("Try again in 10 seconds.", { timeout: 1_500 });
      await expect(reopened.getByText(/Try again in 10 seconds\./)).toHaveCount(1);
      await expect(reopened.getByText("Finalized on Solana")).toBeVisible();
      await expect(reopened.locator(".verdict")).toContainText("NO");
      await expect(reopened.getByRole("link", { name: "Open machine-readable receipt" })).toHaveAttribute("href", `/api${path}`);

      await writeFile(outage, "healthy");
      const nativeRetry = reopened.getByRole("link", { name: "Retry this receipt" });
      await expect(nativeRetry).toHaveAttribute("href", path);
      await nativeRetry.focus();
      const [recheck] = await Promise.all([
        reopened.waitForResponse(response => response.url() === url && response.request().isNavigationRequest()),
        reopened.keyboard.press("Enter"),
      ]);
      expect(recheck.status()).toBe(200);
      await expect(reopened.getByText("Closing price matches the published Coinbase candle")).toBeVisible();
      await expect(nativeRetry).toHaveCount(0);
      await expect(notice).toHaveCount(0);
    } finally {
      await delayedReader.close();
    }

    await page.clock.runFor(1_200);
    await expect.poll(() => refreshes.length).toBe(1);
    await expect(page.getByText("Closing price matches the published Coinbase candle")).toBeVisible();
    await expect(retry).toHaveCount(0);
    const verified = await request.get(api);
    expect(verified.status()).toBe(200);
    const proof = await verified.json();
    expect(proof.sourceCheck).toBe("matches");
    expect(proof.sourceRetryAfter).toBeUndefined();
    await expect(page.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    if (browserName === "chromium") {
      const enlarged = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });
      try {
        const reopened = await enlarged.newPage();
        const cdp = await enlarged.newCDPSession(reopened);
        await cdp.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
        await reopened.goto(url);
        await expect(reopened.getByRole("heading", { name: "Settlement confirmed" })).toBeVisible();
        expect(await reopened.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
        expect(await reopened.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
        expect(await reopened.locator(".receipt-summary").evaluate(summary => {
          const market = summary.firstElementChild!.getBoundingClientRect();
          const verdict = summary.lastElementChild!.getBoundingClientRect();
          return market.bottom <= verdict.top;
        })).toBe(true);
        expect(await reopened.locator(".facts dt, .facts dd").evaluateAll(cells => cells.every(cell => {
          const right = cell.getBoundingClientRect().right;
          const text = document.createRange();
          text.selectNodeContents(cell);
          return Array.from(text.getClientRects()).every(line => line.right <= right + 1);
        }))).toBe(true);
        const nativeShare = reopened.getByRole("link", { name: "Open receipt link", exact: true });
        await nativeShare.focus();
        await expect(nativeShare).toHaveAttribute("href", path);
        await reopened.keyboard.press("Tab");
        await expect(reopened.getByRole("link", { name: "Inspect the published source" })).toBeFocused();
      } finally {
        await enlarged.close();
      }
    }

    await page.goto(`${base}/receipts/invalid`);
    await expect(page.getByText("Invalid Solana transaction signature.")).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open another receipt" })).toBeVisible();
  } finally {
    server.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});
