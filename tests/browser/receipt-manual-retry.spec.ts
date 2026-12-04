import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Request } from "@playwright/test";

test.use({ viewport: { width: 320, height: 800 } });
test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated server for receipt outages");

test("retries the same receipt manually after pending and source checks stop polling", async ({ page, request }) => {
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
    const path = "/receipts/3SVv91fUVVN2Se5MMpuMq5oLYunKaDm1LNqxktmpCuRcr89wPNDZDdSWVE2fbwwanof6GSF4sBLugf9y4ZefXAYE";
    const url = `${base}${path}`;
    const initialTime = Date.parse("2026-12-03T22:00:00Z");
    const refreshes: Request[] = [];
    page.on("request", request => {
      if (request.headers().rsc === "1" && new URL(request.url()).pathname === path) refreshes.push(request);
    });

    async function exhaustRefreshes() {
      for (const [index, delay] of [2_000, 4_000, 8_000].entries()) {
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

    await writeFile(outage, "healthy");
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(url);
    await expect(page.getByText("Closing price matches the published Coinbase candle")).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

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
