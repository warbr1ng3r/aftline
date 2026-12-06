import { expect, test } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };

test.use({ viewport: { width: 320, height: 800 } });

for (const javaScriptEnabled of [true, false]) {
  test(`opens the $102 example from the first screen with JavaScript ${javaScriptEnabled ? "on" : "off"}`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, javaScriptEnabled, viewport: { width: 390, height: 844 } });
    try {
      const page = await context.newPage();
      await page.goto("/compare");
      const entry = page.getByRole("link", { name: "Try $102 example", exact: true });
      await expect(entry).toBeInViewport({ ratio: 1 });
      await entry.click();
      const risk = page.getByRole("region", { name: "Position risk" });
      await expect(risk.getByRole("row").filter({ hasText: "Verified outcome" }).getByRole("cell")).toHaveText(["$0.00", "−$102.00"]);
      await expect(risk.getByRole("heading")).toBeInViewport({ ratio: 1 });
    } finally {
      await context.close();
    }
  });
}

test("prices all four position scenarios and verifies only the outcome supported by both chains", async ({ browser, page }) => {
  await page.goto("/compare?side=DOWN");
  const risk = page.getByRole("region", { name: "Position risk" });
  await risk.getByRole("button", { name: "Try example amounts" }).click();
  const confirmed = risk.getByRole("row").filter({ hasText: "Verified outcome" });
  await expect(confirmed.getByRole("cell")).toHaveText(["$0.00", "−$102.00"]);
  await expect(risk.getByRole("row", { name: /Jupiter only/ }).getByRole("cell")).toHaveText(["$100.00", "−$2.00"]);
  await expect(risk.getByRole("row", { name: /Both pay/ }).getByRole("cell")).toHaveText(["$200.00", "+$98.00"]);

  await page.getByRole("button", { name: "Jupiter UP" }).click();
  await expect(confirmed).toContainText("Both pay");
  await risk.getByLabel("Jupiter shares").fill("100.001");
  await expect(confirmed.getByRole("cell")).toHaveText(["$200.001", "+$98.001"]);
  await page.reload();
  await expect(risk.getByLabel("Jupiter shares")).toHaveValue("100.001");
  expect([...new URL(page.url()).searchParams]).toEqual([["side", "UP"]]);

  const receiver = await browser.newContext();
  try {
    const shared = await receiver.newPage();
    await shared.goto(page.url());
    await expect(shared.getByLabel("Jupiter shares")).toHaveValue("");
  } finally {
    await receiver.close();
  }
});

test("keeps the edited position through native proof forms and restoring the receipt", async ({ browser, page }) => {
  const archived = windows.find(window => window.opensAt === 1796297400)!;
  const market = `https://jup.ag/prediction/BISON-${archived.jupiter.market}`;
  const receipt = [archived.jupiter.openingTransaction, archived.jupiter.settlementTransaction,
    archived.polymarket.reportTransaction, archived.polymarket.settlementTransaction].join(",");
  const original = `/compare?${new URLSearchParams({ market, receipt, recheck: "1", side: "UP" })}`;
  const up = page.getByRole("button", { name: "Jupiter UP", exact: true });
  const down = page.getByRole("button", { name: "Jupiter DOWN", exact: true });
  const jupiter = page.getByRole("region", { name: "Jupiter Forecast" });
  const polymarket = page.getByRole("region", { name: "Polymarket" });

  await page.goto(original);
  await expect(page.getByText("0 of your 2 positions pay out")).toBeVisible();
  await down.click();
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();
  const jupiterSignature = page.getByLabel("Jupiter settlement signature");
  await jupiterSignature.fill(archived.jupiter.settlementTransaction);
  await jupiterSignature.press("Enter");
  await expect(page).toHaveURL(url => url.searchParams.get("jupiter") === archived.jupiter.settlementTransaction);
  expect(new URL(page.url()).searchParams.get("side")).toBe("DOWN");
  await expect(jupiter).toBeFocused();
  await expect(jupiter.getByText("Matches the payout recorded on-chain")).toBeInViewport();
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();

  await up.click();
  const foreignPayout = windows[0].polymarket.settlementTransaction;
  const polymarketHash = page.getByLabel("Polymarket payout hash");
  await polymarketHash.fill(foreignPayout);
  await polymarketHash.press("Enter");
  await expect(page).toHaveURL(url => url.searchParams.get("polymarket") === foreignPayout);
  expect(new URL(page.url()).searchParams.get("side")).toBe("UP");
  const rejection = polymarket.getByRole("alert");
  await expect(polymarket).toBeFocused();
  await expect(rejection).toBeInViewport();
  await expect(rejection).toContainText("This transaction belongs to a different Polymarket condition.");
  await expect(page.getByTestId("combined-payout")).toHaveCount(0);
  await expect(up).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Try example amounts" }).click();
  await expect(page.getByRole("table", { name: "Payout and net result before fees" }).getByRole("row")).toHaveCount(5);
  await expect(page.getByText("Verified outcome", { exact: true })).toHaveCount(0);

  await down.click();
  await page.getByRole("link", { name: "Restore the reference transactions" }).click();
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
  expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({ market, recheck: "1", side: "DOWN", receipt });

  const receiver = await browser.newContext({ viewport: { width: 320, height: 800 } });
  try {
    const shared = await receiver.newPage();
    await shared.goto(new URL(original, page.url()).href);
    await expect(shared.getByText("0 of your 2 positions pay out")).toBeVisible();
    expect(await shared.evaluate(() => window.scrollY)).toBe(0);
  } finally {
    await receiver.close();
  }
  await page.goto(original);
  await expect(page.getByText("0 of your 2 positions pay out")).toBeVisible();
  await expect(up).toHaveAttribute("aria-pressed", "true");

  await jupiterSignature.fill(archived.jupiter.settlementTransaction);
  await expect(down).toBeEnabled();
  // Submit before Next can render the updated hidden field.
  await down.evaluate(button => {
    const form = document.querySelector<HTMLInputElement>("#forecast-jupiter")!.form!;
    (button as HTMLButtonElement).click();
    form.requestSubmit();
  });
  await expect(page).toHaveURL(url => url.searchParams.get("jupiter") === archived.jupiter.settlementTransaction &&
    url.searchParams.get("side") === "DOWN");
});
