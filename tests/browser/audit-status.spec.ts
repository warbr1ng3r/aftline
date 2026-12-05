import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 320, height: 800 }, javaScriptEnabled: false });
test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated server for the two evidence outages");

test("keeps audit results independent and lets readers recheck only when evidence is unavailable", async ({ page, request }) => {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No local port available");
  listener.close();
  await once(listener, "close");

  const directory = await mkdtemp(join(tmpdir(), "aftline-audit-outage-"));
  const outage = join(directory, "mode");
  await writeFile(outage, "healthy");
  const base = `http://127.0.0.1:${address.port}`;
  const server = spawn(process.execPath, [
    "--require", "./tests/browser/fixtures/audit-evidence-outage.cjs",
    "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(address.port),
  ], { env: { ...process.env, AFTLINE_AUDIT_OUTAGE_FILE: outage, PREDICT_DEVNET_RPC_URL: "https://api.devnet.solana.com" }, stdio: "inherit" });
  const closed = once(server, "close");

  try {
    await expect.poll(async () => (await request.get(`${base}/audit`).catch(() => undefined))?.ok()).toBe(true);
    const market = "Cz6QLAmeFr1v8scVA4zi1G8gHngkx6Vs3mdQEEhr1wtU";
    const signature = "3SVv91fUVVN2Se5MMpuMq5oLYunKaDm1LNqxktmpCuRcr89wPNDZDdSWVE2fbwwanof6GSF4sBLugf9y4ZefXAYE";
    const path = `/audit?market=${market}`;
    const url = `${base}${path}`;
    const explorerMarket = `https://explorer.solana.com/address/${market}?cluster=devnet`;
    const source = page.getByRole("region", { name: "Independent source check" });
    const transaction = page.getByRole("region", { name: "Evidence in the transaction" });
    const retry = page.getByRole("link", { name: "Recheck this market" });
    const resolve = transaction.getByRole("link", { name: "View the resolve transaction" });
    const directReceipt = transaction.getByRole("link", { name: "Open a receipt with its signature or devnet link" });

    await writeFile(outage, "account");
    await page.goto(`${base}/audit`);
    await page.getByLabel("PREDICT market address or link").fill(explorerMarket);
    await page.getByRole("button", { name: "Audit market" }).click();
    await expect(page.getByText("Could not read the market from Solana. Try again shortly.")).toBeVisible();
    await expect(source).toHaveCount(0);
    await expect(transaction).toHaveCount(0);
    await expect(retry).toHaveAttribute("href", path, { timeout: 3_000 });

    await writeFile(outage, "throttled");
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(url);
    await expect(page.getByText("Solana devnet is rate-limiting requests. Try again in 12 seconds.")).toBeVisible();
    await expect(retry).toHaveAttribute("href", path);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await writeFile(outage, "healthy");
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(source.getByText("Outcome matches the source")).toBeVisible();
    await expect(transaction.getByText("The recorded snapshot matches the source.")).toBeVisible();
    await expect(resolve).toHaveAttribute("href", `https://explorer.solana.com/tx/${signature}?cluster=devnet`);
    await expect(directReceipt).toHaveCount(0);
    await expect(retry).toHaveCount(0);

    await writeFile(outage, "source");
    await page.goto(`${base}/audit?${new URLSearchParams({ market: explorerMarket })}`);
    await expect(page.getByText("Finalized account on Solana")).toBeVisible();
    await expect(source.getByText(/source (?:data )?is temporarily unavailable/i)).toBeVisible();
    await expect(resolve).toBeVisible();
    await expect(retry).toHaveAttribute("href", path, { timeout: 3_000 });
    await expect(transaction.getByText(/recorded snapshot was found.*source data is temporarily unavailable/i)).toBeVisible();

    await writeFile(outage, "history");
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(url);
    await expect(source.getByText("Outcome matches the source")).toBeVisible();
    await expect(transaction.getByText("Resolve transaction data is temporarily unavailable.")).toBeVisible();
    await expect(resolve).toHaveCount(0);
    await expect(directReceipt).toHaveCount(0);
    await expect(retry).toHaveAttribute("href", path);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    for (const [mode, sourceSeconds, transactionSeconds] of [
      ["source-throttled", 42, undefined],
      ["history-throttled", undefined, 61],
      ["transaction-throttled", undefined, 47],
      ["both-throttled", 42, 61],
    ] as const) {
      await writeFile(outage, mode);
      await retry.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByText("Finalized account on Solana")).toBeVisible();
      if (sourceSeconds) {
        await expect(source.getByText(`Source data is temporarily unavailable. Try again in ${sourceSeconds} seconds.`)).toBeVisible();
      } else {
        await expect(source.getByText("Outcome matches the source")).toBeVisible();
      }
      if (transactionSeconds) {
        await expect(transaction.getByText(`Resolve transaction data is temporarily unavailable. Try again in ${transactionSeconds} seconds.`)).toBeVisible();
        await expect(resolve).toHaveCount(0);
      } else {
        await expect(resolve).toHaveAttribute("href", `https://explorer.solana.com/tx/${signature}?cluster=devnet`);
      }
      await expect(retry).toHaveAttribute("href", path);
    }

    await writeFile(outage, "empty");
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(transaction.getByText("No matching resolve transaction was found in the recent market history.")).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(directReceipt).toHaveAttribute("href", "/#open-receipt", { timeout: 3_000 });
    await directReceipt.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`${base}/#open-receipt`);
    await expect(page.getByRole("heading", { name: "Open a public receipt" })).toBeVisible();

    const explorer = `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
    const solscan = `https://solscan.io/tx/${signature}?cluster=devnet`;
    const outbound: string[] = [];
    await page.route(url => url.origin !== base, route => {
      outbound.push(route.request().url());
      return route.abort();
    });
    const receiptPath = `/receipts/${signature}`;
    const field = page.getByLabel("Settlement transaction signature or devnet link from Solana Explorer or Solscan", { exact: true });
    const openReceipt = page.getByRole("button", { name: "Open receipt", exact: true });
    const nativeLookup = async (value: string) => {
      await field.fill(value);
      // A few milliseconds after a navigation to "#open-receipt" the browser may still move the focus once, to the
      // body. A key pressed on the button before that reaches the body and submits nothing. Wait for the page to
      // render first (the stability check spans two frames), then give the button the focus.
      await openReceipt.scrollIntoViewIfNeeded();
      await openReceipt.focus();
      const submitted = page.waitForResponse(response => {
        const requested = new URL(response.url());
        return requested.pathname === "/receipts" && requested.searchParams.get("transaction") === value;
      }, { timeout: 8_000 });
      await openReceipt.press("Enter");
      const response = await submitted;
      expect(response.request().method()).toBe("GET");
      return response;
    };
    await expect(openReceipt).toBeEnabled({ timeout: 2_000 });
    for (const invalid of [
      solscan.replace("devnet", "mainnet-beta"),
      `${solscan}&cluster=devnet`,
      solscan.replace("solscan.io", "solscan.io.example.com"),
      solscan.replace("/tx/", "/account/"),
    ]) {
      const response = await nativeLookup(invalid);
      expect(response.headers().location).toBeUndefined();
      await expect(page.getByRole("heading", { name: "Invalid receipt lookup" })).toBeVisible();
      await page.goto(`${base}/#open-receipt`);
    }
    const duplicate = new URLSearchParams([["transaction", signature], ["transaction", explorer]]);
    await page.goto(`${base}/receipts?${duplicate}`);
    await expect(page.getByRole("heading", { name: "Invalid receipt lookup" })).toBeVisible();
    await page.getByRole("link", { name: "Back to receipt lookup" }).click();
    await expect(page).toHaveURL(`${base}/#open-receipt`);

    const receipts = [];
    for (const value of [signature, explorer, solscan]) {
      const redirect = await nativeLookup(value);
      expect(redirect.status()).toBe(307);
      expect(redirect.headers().location).toBe(receiptPath);
      await expect(page).toHaveURL(`${base}${receiptPath}`);
      await expect(page.getByRole("heading", { name: "Settlement confirmed" })).toBeVisible();
      const json = await request.get(`${base}/api${receiptPath}`);
      expect(json.status()).toBe(200);
      const receipt = await json.json();
      expect(receipt).toMatchObject({ signature, slot: "528724364", observation: { outcome: "NO" }, sourceCheck: "matches" });
      receipts.push(receipt);
      await page.goto(`${base}/#open-receipt`);
    }
    expect(receipts.slice(1)).toEqual([receipts[0], receipts[0]]);
    await page.goto(`${base}/receipts`);
    await expect(page).toHaveURL(`${base}/#open-receipt`);
    expect(outbound).toEqual([]);

    await page.goto(url);
    await page.getByRole("link", { name: "AutoCall example" }).click();
    await expect(source.getByText("This market’s rule cannot be recalculated here.")).toBeVisible();
    await expect(transaction.getByText("No matching resolve transaction was found in the recent market history.")).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(page.getByText(/No wallet required\./)).toBeVisible();
    await expect(page.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);

    for (const [mode, error] of [
      ["missing", "This market was not found on Solana devnet."],
      ["wrong-owner", "This account is not a PREDICT market."],
    ]) {
      await writeFile(outage, mode);
      await page.goto(url);
      await expect(page.getByText(error)).toBeVisible();
      await expect(retry).toHaveCount(0);
    }
    await page.goto(`${base}/audit?market=invalid-market`);
    await expect(page.getByText("Paste a PREDICT devnet market address, market ID, or devnet link.")).toBeVisible();
    await expect(retry).toHaveCount(0);
  } finally {
    server.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});
