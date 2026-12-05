import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { allowClipboard } from "./fixtures/clipboard";

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated server for the discovery outage");

test("shares verified transactions outside the journal when indexes and historical logs are unavailable", async ({ browser, browserName, page, request }) => {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No local port available");
  listener.close();
  await once(listener, "close");

  const directory = await mkdtemp(join(tmpdir(), "aftline-resolution-outage-"));
  const outage = join(directory, "offline");
  const base = `http://127.0.0.1:${address.port}`;
  const server = spawn(process.execPath, [
    "--require", "./tests/browser/fixtures/forecast-resolution-outage.cjs",
    "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(address.port),
  ], { env: { ...process.env, AFTLINE_RESOLUTION_OUTAGE_FILE: outage }, stdio: "inherit" });
  const closed = once(server, "close");
  const receiver = await browser.newContext({ viewport: { width: 320, height: 800 } });

  try {
    await expect.poll(async () => (await request.get(base).catch(() => undefined))?.ok()).toBe(true);
    await allowClipboard(page.context(), browserName);
    const market = "https://jup.ag/prediction/BISON-7VcbRw6Mcovd5vMsK1NChu2jeDXqX125uMQGe5u1TwY8";
    const clean = new URL(`/compare?${new URLSearchParams({ market, side: "UP" })}`, base);
    await page.goto(clean.href);
    await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
    const hashes = await Promise.all([
      "Opening price transaction", "Closing price and outcome transaction", "Price report transaction", "Payout transaction",
    ].map(label => page.getByRole("link", { name: label }).getAttribute("href").then(url => new URL(url!).pathname.split("/").at(-1)!)));

    await page.getByRole("button", { name: "Copy receipt link" }).click();
    await expect(page.getByRole("button", { name: "Link copied" })).toBeVisible();
    const receipt = new URL(await page.evaluate(() => navigator.clipboard.readText()));
    expect(receipt.searchParams.get("side")).toBeNull();
    expect(receipt.searchParams.get("receipt")).toBe(hashes.join(","));

    await page.getByRole("button", { name: "Copy comparison link" }).click();
    await expect(page.locator(".position-check").getByRole("button", { name: "Link copied" })).toBeVisible();
    const shared = new URL(await page.evaluate(() => navigator.clipboard.readText()));
    expect(shared.searchParams.get("market")).toBe(market);
    expect(shared.searchParams.get("side")).toBe("UP");
    expect(shared.searchParams.get("receipt")).toBe(hashes.join(","));
    expect(shared.hash).toBe("#opposing-positions");

    await writeFile(outage, "");
    const recipient = await receiver.newPage();
    await recipient.goto(clean.href);
    await expect(recipient.getByText("Awaiting proof", { exact: true })).toBeVisible();
    await expect(recipient.getByText(/of your 2 positions pay out/)).toHaveCount(0);
    await expect(recipient.getByRole("button", { name: "Copy receipt link" })).toHaveCount(0);
    const strip = recipient.getByRole("region", { name: "Matched UTC window" });
    await allowClipboard(receiver, browserName);
    await strip.getByRole("button", { name: "Copy market link" }).click();
    await expect(strip.getByRole("button", { name: "Link copied" })).toBeVisible();
    const pendingMarket = new URL(await recipient.evaluate(() => navigator.clipboard.readText()));
    expect([...pendingMarket.searchParams]).toEqual([["market", market]]);
    expect(pendingMarket.hash).toBe("");

    const positions = recipient.locator(".position-check");
    await positions.getByRole("button", { name: "Copy comparison link" }).click();
    await expect(positions.getByRole("button", { name: "Link copied" })).toBeVisible();
    const pendingComparison = new URL(await recipient.evaluate(() => navigator.clipboard.readText()));
    expect([...pendingComparison.searchParams]).toEqual([["market", market], ["side", "UP"]]);
    expect(pendingComparison.hash).toBe("#opposing-positions");
    const pendingRecipient = await receiver.newPage();
    await pendingRecipient.goto(pendingComparison.href);
    await expect(pendingRecipient.getByText("Awaiting proof", { exact: true })).toBeVisible();
    await expect(pendingRecipient.getByRole("button", { name: "Jupiter UP", exact: true })).toHaveAttribute("aria-pressed", "true");
    await pendingRecipient.close();

    await recipient.goto(receipt.href);
    await expect(recipient.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
    await expect(strip.getByRole("button", { name: "Copy receipt link" })).toBeVisible();
    await expect(strip.getByRole("button", { name: "Copy market link" })).toHaveCount(0);

    await recipient.goto(shared.href);
    await expect(recipient.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
    await expect(recipient.getByRole("button", { name: "Jupiter UP", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(recipient.getByText("1 of your 2 positions pay out")).toBeVisible();

    const foreign = new URL(shared.href);
    const foreignSettlement = "2ocDJbT2cEWkTUPHEtk5pdguY6yPF3zM3mHXeXXKBMg7uxuyEiaQuBFA47fvbHcXFAaxR9b3aaE9TjZNPrExtj2R";
    foreign.searchParams.set("receipt", [hashes[0], foreignSettlement, hashes[2], hashes[3]].join(","));
    await recipient.goto(foreign.href);
    const jupiter = recipient.getByRole("region", { name: "Jupiter Forecast" });
    await expect(jupiter.getByRole("alert")).toContainText("This transaction belongs to a different Jupiter Forecast market.");
    await expect(recipient.getByText(/of your 2 positions pay out/)).toHaveCount(0);
    await expect(strip.getByRole("button", { name: "Copy receipt link" })).toHaveCount(0);
    await strip.getByRole("button", { name: "Copy market link" }).click();
    await expect(strip.getByRole("button", { name: "Link copied" })).toBeVisible();
    const rejectedMarket = new URL(await recipient.evaluate(() => navigator.clipboard.readText()));
    expect(rejectedMarket.href).toBe(pendingMarket.href);
    expect(await recipient.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    const manual = new URL(clean.href);
    manual.searchParams.set("jupiter", foreignSettlement);
    await recipient.goto(manual.href);
    await expect(jupiter.getByRole("alert")).toContainText("This transaction belongs to a different Jupiter Forecast market.");
    await expect(strip.getByRole("button", { name: "Copy market link" })).toBeVisible();
    await expect(strip.getByRole("button", { name: "Copy receipt link" })).toHaveCount(0);

    for (const repeated of [false, true]) {
      const bad = new URL(shared.href);
      if (repeated) bad.searchParams.append("receipt", "invalid");
      else bad.searchParams.set("receipt", "invalid");
      await recipient.goto(bad.href);
      await expect(recipient.getByRole("region", { name: "Import a market pair" }).getByRole("alert"))
        .toContainText("Shared receipt rejected");
      await expect(recipient.getByText("Payouts verified", { exact: true })).toHaveCount(0);
    }

    await recipient.goto(`${base}/walkthrough`, { waitUntil: "domcontentloaded" });
    await recipient.getByRole("link", { name: "Open the recorded live window" }).click();
    await expect(recipient.getByRole("region", { name: "Matched UTC window" })).toContainText("20:30–20:45");
    await expect(recipient.getByText("Matches the payout recorded on-chain")).toHaveCount(2, { timeout: 5_000 });
    await expect(recipient.getByRole("button", { name: "Jupiter DOWN", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(recipient.getByText("1 of your 2 positions pay out")).toBeVisible();
  } finally {
    await receiver.close();
    server.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});
