import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

const signature = "2BNTeX9zC2nB8HqcLbGMq71J3HfS8aKGZxiAxNuPk8F6BbkUFgfuMGQTK6hgQpsenV2w7xhFK8Ty2d4tByt7W7Zf";

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated devnet receipt fixture");

test("preserves shared PREDICT receipt errors across the HTML and JSON routes", async ({ browser, request }) => {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No local port available");
  listener.close();
  await once(listener, "close");

  const directory = await mkdtemp(join(tmpdir(), "aftline-pyth-overlap-"));
  const modeFile = join(directory, "mode");
  await writeFile(modeFile, "healthy");
  const base = `http://127.0.0.1:${address.port}`;
  const path = `/receipts/${signature}`;
  const routes = { html: `${base}${path}`, json: `${base}/api${path}` };
  const server = spawn(process.execPath, [
    "--require", "./tests/browser/fixtures/pyth-receipt-overlap.cjs",
    "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(address.port),
  ], {
    env: { ...process.env, AFTLINE_PYTH_RECEIPT_MODE: modeFile, PREDICT_DEVNET_RPC_URL: "https://api.devnet.solana.com" },
    stdio: "inherit",
  });
  const closed = once(server, "close");
  try {
    await expect.poll(async () => (await request.get(`${base}/compare?live=1`, { maxRedirects: 0 })
      .catch(() => undefined))?.status()).toBe(307);

    for (const [mode, owner, expectedStatus, delay] of [
      ["html-throttled", "html", 503, "37"], ["json-throttled", "json", 503, "37"],
      ["conflict", "html", 422, undefined], ["transport", "json", 503, undefined],
    ] as const) {
      await writeFile(modeFile, mode);
      const first = request.get(routes[owner]);
      await expect.poll(() => access(`${modeFile}.${mode}.held`).then(() => true, () => false)).toBe(true);
      const [leading, following] = await Promise.all([first, request.get(routes[owner === "html" ? "json" : "html"])]);
      const [html, json] = owner === "html" ? [leading, following] : [following, leading];
      expect(await readFile(`${modeFile}.${mode}.held`, "utf8")).toBe("1\n");
      expect(html.status()).toBe(200);
      expect(json.status()).toBe(expectedStatus);
      expect(json.headers()["retry-after"]).toBe(delay);
      const page = await html.text();
      expect(page).toContain("Receipt unavailable");
      expect(page).not.toContain("Finalized on Solana");
      expect(page).not.toContain("Receipt pending");
      expect(Object.keys(await json.json())).toEqual(["error"]);
      if (delay) expect(page).toContain("Try again in 37 seconds.");
      if (mode === "conflict") expect(page).toContain("The resolver or Pyth account has an unexpected owner.");
      if (mode === "transport") expect(page).toContain("Could not read the finalized transaction.");
      expect(page.includes("Retry this receipt")).toBe(expectedStatus === 503);
      if (expectedStatus === 422) expect(page).not.toContain("Check transaction on Solana Explorer");
    }

    const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });
    try {
      const page = await context.newPage();
      async function expectReceiptToFitLargeText() {
        expect(await page.evaluate(() => {
          const root = document.documentElement;
          root.style.fontSize = "32px";
          return root.scrollWidth <= root.clientWidth;
        })).toBe(true);
      }

      await writeFile(modeFile, "transport-native");
      await page.goto(routes.html);
      const retry = page.getByRole("link", { name: "Retry this receipt", exact: false });
      await expect(retry).toHaveAttribute("href", path);
      await writeFile(modeFile, "oracle-native");
      await retry.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByText("The finalized resolver and Pyth account snapshot is temporarily unavailable.")).toBeVisible();
      await expectReceiptToFitLargeText();
      expect(await readFile(`${modeFile}.oracle-native.settlement`, "utf8")).toBe("1\n");
      await expect(page.getByText("Finalized on Solana")).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Open machine-readable receipt" })).toHaveCount(0);
      const partial = await request.get(routes.json);
      expect(partial.status()).toBe(503);
      expect(await partial.json()).toEqual({ error: "The finalized resolver and Pyth account snapshot is temporarily unavailable." });

      const explorerUrl = `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
      await context.route(url => url.href === explorerUrl, route => route.fulfill({ contentType: "text/html", body: "<title>Solana Explorer</title>" }));
      const explorer = page.getByRole("link", { name: "Check transaction on Solana Explorer" });
      await retry.focus();
      await page.keyboard.press("Tab");
      await expect(explorer).toBeFocused({ timeout: 3_000 });
      await expect(explorer).toBeInViewport({ ratio: 1 });
      await expect(explorer).toHaveAttribute("href", explorerUrl);
      const [opened] = await Promise.all([page.waitForEvent("popup"), page.keyboard.press("Enter")]);
      await expect(opened).toHaveURL(explorerUrl);
      await opened.close();

      await writeFile(modeFile, "healthy");
      await retry.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(routes.html);
      await expect(page.getByRole("heading", { name: "Settlement confirmed" })).toBeVisible();
      await expectReceiptToFitLargeText();
      await expect(page.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Open receipt link", exact: true })).toHaveAttribute("href", path);
      const json = await request.get(routes.json);
      expect(json.status()).toBe(200);
      expect(await json.json()).toMatchObject({
        kind: "pyth", outcome: "NO", closeUsd: "89.83391792",
        transactions: [{ slot: "519685490" }, { slot: "519688004" }, { signature, slot: "519688026" }],
      });
      expect(await readFile(`${modeFile}.healthy.settlement`, "utf8")).toBe("1\n");

      for (const invalid of ["invalid", ` ${signature}`, `${signature.slice(0, -1)}0`]) {
        await page.goto(`${base}/receipts/${encodeURIComponent(invalid)}`);
        await expect(page.getByText("Invalid Solana transaction signature.")).toBeVisible();
        await expectReceiptToFitLargeText();
        await expect(explorer).toHaveCount(0);
        await expect(retry).toHaveCount(0);
      }
    } finally {
      await context.close();
    }
  } finally {
    server.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});
