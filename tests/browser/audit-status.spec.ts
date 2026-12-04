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
    const market = "GLWqVSfoehLezSmHDL3Ah1cSWcuD6qESn28cbukqwtBq";
    const path = `/audit?market=${market}`;
    const url = `${base}${path}`;
    const explorerMarket = `https://explorer.solana.com/address/${market}?cluster=devnet`;
    const source = page.getByRole("region", { name: "Independent source check" });
    const transaction = page.getByRole("region", { name: "Evidence in the transaction" });
    const retry = page.getByRole("link", { name: "Recheck this market" });
    const resolve = transaction.getByRole("link", { name: "View the resolve transaction" });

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
    await expect(retry).toHaveAttribute("href", path);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await writeFile(outage, "empty");
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(transaction.getByText("No matching resolve transaction was found in the recent market history.")).toBeVisible();
    await expect(retry).toHaveCount(0);

    await page.getByRole("link", { name: "AutoCall example" }).click();
    await expect(source.getByText("This market’s rule cannot be recalculated here.")).toBeVisible();
    await expect(transaction.getByText("No matching resolve transaction was found in the recent market history.")).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(page.getByText(/No wallet required\./)).toBeVisible();
    await expect(page.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);
  } finally {
    server.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});
