import { expect, test } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };

test.use({ viewport: { width: 320, height: 800 } });

test("keeps the edited position through native proof forms and restoring the receipt", async ({ browser, page }) => {
  const archived = windows.find(window => window.opensAt === 1796297400)!;
  const market = `https://jup.ag/prediction/BISON-${archived.jupiter.market}`;
  const receipt = [archived.jupiter.openingTransaction, archived.jupiter.settlementTransaction,
    archived.polymarket.reportTransaction, archived.polymarket.settlementTransaction].join(",");
  const original = `/compare?${new URLSearchParams({ market, receipt, recheck: "1", side: "UP" })}`;
  const up = page.getByRole("button", { name: "Jupiter UP", exact: true });
  const down = page.getByRole("button", { name: "Jupiter DOWN", exact: true });

  await page.goto(original);
  await expect(page.getByText("0 of 2 positions pay out")).toBeVisible();
  await down.click();
  await expect(page.getByText("2 of 2 positions pay out")).toBeVisible();
  await page.getByLabel("Jupiter settlement signature").fill(archived.jupiter.settlementTransaction);
  await page.getByRole("button", { name: "Check Jupiter transaction" }).click();
  await expect(page).toHaveURL(url => url.searchParams.get("jupiter") === archived.jupiter.settlementTransaction);
  expect(new URL(page.url()).searchParams.get("side")).toBe("DOWN");
  await expect(page.getByText("2 of 2 positions pay out")).toBeVisible();

  await up.click();
  const foreignPayout = windows[0].polymarket.settlementTransaction;
  await page.getByLabel("Polymarket payout hash").fill(foreignPayout);
  await page.getByRole("button", { name: "Check Polymarket transaction" }).click();
  await expect(page).toHaveURL(url => url.searchParams.get("polymarket") === foreignPayout);
  expect(new URL(page.url()).searchParams.get("side")).toBe("UP");
  await expect(page.getByRole("region", { name: "Polymarket" }).getByRole("alert"))
    .toContainText("This transaction belongs to a different Polymarket condition.");
  await expect(page.getByTestId("combined-payout")).toHaveCount(0);
  await expect(up).toHaveAttribute("aria-pressed", "true");

  await down.click();
  await page.getByRole("link", { name: "Restore the reference transactions" }).click();
  await expect(page.getByText("2 of 2 positions pay out")).toBeVisible();
  expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({ market, recheck: "1", side: "DOWN", receipt });

  const receiver = await browser.newContext({ viewport: { width: 320, height: 800 } });
  try {
    const shared = await receiver.newPage();
    await shared.goto(new URL(original, page.url()).href);
    await expect(shared.getByText("0 of 2 positions pay out")).toBeVisible();
  } finally {
    await receiver.close();
  }
  await page.goto(original);
  await expect(page.getByText("0 of 2 positions pay out")).toBeVisible();
  await expect(up).toHaveAttribute("aria-pressed", "true");
});
