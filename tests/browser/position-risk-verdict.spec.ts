import { expect, test, type Locator } from "@playwright/test";

// The verdict above the four-scenario table of the position card, on the saved $102 examples: both payouts are
// verified there, so the card states the result that happened, in the words of the selected sides, and links the
// transactions that recorded both payouts. Before the close the same place holds the possible loss
// (position-risk-open-window.spec.ts); with an open or rejected proof it states that status (position-risk-proof-states.spec.ts).

const phone = { width: 390, height: 844 };
const actual = (outcome: string, payout: string, net: string) => `Actual result before fees: ${outcome}. Payout ${payout}, net ${net}.`;
const examples = [
  { name: "the $102 example", path: "/compare?amounts=example&side=DOWN#position-risk", chosen: "DOWN", other: "UP" },
  { name: "the reverse $102 example", path: "/compare?example=reverse&side=UP&amounts=example#position-risk", chosen: "UP", other: "DOWN" },
];

// The verdict box: inside the phone's width, above the table, with every one of its lines inside the box.
async function expectReadable(verdict: Locator) {
  const geometry = await verdict.evaluate(element => {
    const box = element.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(element);
    const lines = [...text.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
    return {
      inside: box.left >= 0 && box.right <= innerWidth && lines.every(line => line.left >= box.left - 1 && line.right <= box.right + 1),
      fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    };
  });
  expect(geometry).toEqual({ inside: true, fits: true });
  const table = verdict.locator("xpath=following-sibling::table[1]");
  await expect(table).toHaveCount(1);
  expect((await verdict.boundingBox())!.y + (await verdict.boundingBox())!.height).toBeLessThanOrEqual((await table.boundingBox())!.y + 1);
}

for (const javaScriptEnabled of [true, false]) {
  for (const example of examples) {
    test(`${example.name} states the actual result above the table with JavaScript ${javaScriptEnabled ? "on" : "off"}`, async ({ browser }) => {
      const context = await browser.newContext({ javaScriptEnabled, viewport: phone });
      try {
        const page = await context.newPage();
        await page.goto(example.path);
        await expect(page.getByTestId("settlement-status")).toHaveText("Payouts verified");
        const risk = page.getByRole("region", { name: "Position risk" });
        await expect(page.getByRole("button", { name: `Jupiter ${example.chosen}`, exact: true })).toHaveAttribute("aria-pressed", "true");
        await expect(risk.getByRole("heading")).toHaveCount(1);
        await expect(risk.getByRole("heading")).toBeInViewport({ ratio: 1 });

        // The result in the words of the selected positions: both lost although each venue paid its other side.
        const verdict = risk.getByTestId("risk-summary");
        await expect(verdict).toHaveAttribute("data-state", "actual");
        await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Neither of your positions pays out", "$0.00", "−$102.00"));
        await expect(risk.getByTestId("risk-scenario")).toHaveText("Neither of your positions pays out.");
        await expect(risk.getByTestId("risk-payout")).toHaveText("$0.00");
        await expect(risk.getByTestId("risk-net")).toHaveText("−$102.00");
        await expect(risk.getByTestId("risk-net")).toHaveClass(/\brisk-negative\b/);
        await expect(risk.getByTestId("risk-possible")).toHaveCount(0);
        await expect(risk.getByTestId("risk-loss")).toHaveCount(0);
        await expect(risk.getByTestId("risk-status")).toHaveCount(0);

        // The confirmed records are the very transaction links the venue cards show: the one that recorded each payout.
        const records = risk.getByTestId("risk-records");
        await expect(records).toHaveText("Confirmed records: Jupiter Forecast payout record ↗ · Polymarket payout record ↗");
        const closing = page.getByRole("region", { name: "Jupiter Forecast" }).getByRole("link", { name: "Closing price and outcome transaction" });
        const payout = page.getByRole("region", { name: "Polymarket" }).getByRole("link", { name: "Payout transaction" });
        const [closingRecord, payoutRecord] = [records.locator('[data-leg="primary"]'), records.locator('[data-leg="polymarket"]')];
        await expect(closingRecord).toHaveAttribute("href", (await closing.getAttribute("href"))!);
        await expect(payoutRecord).toHaveAttribute("href", (await payout.getAttribute("href"))!);
        expect(await closingRecord.getAttribute("href")).toMatch(/^https:\/\/explorer\.solana\.com\/tx\/[1-9A-HJ-NP-Za-km-z]{64,88}$/);
        expect(await payoutRecord.getAttribute("href")).toMatch(/^https:\/\/polygon\.blockscout\.com\/tx\/0x[0-9a-f]{64}$/);
        for (const [link, label] of [[closingRecord, "Closing price and outcome transaction"], [payoutRecord, "Payout transaction"]] as const) {
          await expect(link).toHaveAttribute("title", label);
          await expect(link).toHaveAttribute("target", "_blank");
          await expect(link).toHaveAttribute("rel", "noreferrer");
        }
        await expect(records.getByRole("link")).toHaveCount(2);

        // The table below is unchanged: its four scenarios, with the outcome both chains verified still highlighted.
        const table = risk.getByRole("table", { name: "Payout and net result before fees" });
        await expect(table.getByRole("row")).toHaveCount(5);
        await expect(risk.locator(".risk-verified")).toHaveCount(1);
        await expect(risk.locator(".risk-verified")).toContainText("Neither pays");
        await expect(risk.locator(".risk-verified").getByRole("cell")).toHaveText(["$0.00", "−$102.00"]);
        await expect(risk.locator(".risk-scenarios tbody tr")).toHaveCount(4);
        await expect(risk.getByLabel("Jupiter shares")).toHaveValue("100");
        await expect(risk.getByLabel("Polymarket cost (USD)")).toHaveValue("47");
        await expect(page.getByText("0 of your 2 positions pay out")).toBeVisible();
        await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
        await expectReadable(verdict);
      } finally {
        await context.close();
      }
    });
  }
}

test("the actual result follows a change of side, and the highlighted row with it", async ({ page }) => {
  await page.setViewportSize(phone);
  await page.goto("/compare?amounts=example&side=DOWN#position-risk");
  const risk = page.getByRole("region", { name: "Position risk" });
  await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Neither of your positions pays out", "$0.00", "−$102.00"));
  await expect(risk.locator(".risk-verified")).toContainText("Neither pays");

  // The other choice on the Solana venue held both winning sides of this window.
  await page.getByRole("button", { name: "Jupiter UP", exact: true }).click();
  await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Both of your positions pay out", "$200.00", "+$98.00"));
  await expect(risk.getByTestId("risk-net")).toHaveClass(/\brisk-gain\b/);
  await expect(risk.locator(".risk-verified")).toContainText("Both pay");
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();
  await expect(risk.getByTestId("risk-records").getByRole("link")).toHaveCount(2);

  await page.getByRole("button", { name: "Jupiter DOWN", exact: true }).click();
  await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Neither of your positions pays out", "$0.00", "−$102.00"));
  await expect(risk.locator(".risk-verified")).toContainText("Neither pays");
});

test("incomplete amounts make no claim: no verdict until shares and both costs are entered", async ({ page }) => {
  await page.goto("/compare?side=DOWN");
  const risk = page.getByRole("region", { name: "Position risk" });
  await expect(page.getByTestId("settlement-status")).toHaveText("Payouts verified");
  const hint = risk.getByRole("status");
  const fields = ["Jupiter shares", "Jupiter cost (USD)", "Polymarket shares", "Polymarket cost (USD)"] as const;
  // Both payouts are verified, yet without amounts the card states no result.
  await expect(risk.getByTestId("risk-summary")).toHaveCount(0);
  await expect(hint).toHaveCount(0);

  const values = ["100", "55", "100", "47"];
  for (const [index, label] of fields.entries()) {
    await risk.getByLabel(label).fill(values[index]);
    // The last field completes the four amounts.
    if (index < 3) {
      await expect(risk.getByTestId("risk-summary")).toHaveCount(0);
      await expect(hint).toHaveText("Enter positive share counts and both costs, with up to six decimal places.");
    }
  }
  await expect(risk.getByTestId("risk-summary")).toHaveAttribute("data-state", "actual");

  for (const [label, value] of [["Jupiter shares", "0"], ["Polymarket cost (USD)", ""], ["Polymarket cost (USD)", "-1"],
    ["Polymarket cost (USD)", "1.0000001"], ["Jupiter shares", "abc"]] as const) {
    await risk.getByLabel(label).fill(value);
    await expect(risk.getByTestId("risk-summary")).toHaveCount(0);
    await expect(hint).toHaveText("Enter positive share counts and both costs, with up to six decimal places.");
  }
  await risk.getByLabel("Jupiter shares").fill("100");
  await risk.getByLabel("Polymarket cost (USD)").fill("47");
  await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Neither of your positions pays out", "$0.00", "−$102.00"));
});

test("zero cost: the result is $0.00 and nothing negative is shown", async ({ page }) => {
  await page.goto("/compare?amounts=example&side=DOWN");
  const risk = page.getByRole("region", { name: "Position risk" });
  await risk.getByLabel("Jupiter cost (USD)").fill("0");
  await risk.getByLabel("Polymarket cost (USD)").fill("0");
  await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Neither of your positions pays out", "$0.00", "$0.00"));
  await expect(risk.getByTestId("risk-net")).not.toHaveClass(/\brisk-negative\b/);
  await expect(risk.locator(".risk-summary")).not.toContainText("−");
  await expect(risk.locator(".risk-scenarios")).not.toContainText("−");
  await expect(risk.locator(".risk-scenarios tbody tr").nth(3).getByRole("cell")).toHaveText(["$200.00", "+$200.00"]);
});

test("costs above the most the shares can pay lose in every scenario, by exact microdollars", async ({ page }) => {
  await page.goto("/compare?amounts=example&side=DOWN");
  const risk = page.getByRole("region", { name: "Position risk" });
  const amounts = [["Jupiter shares", "1"], ["Jupiter cost (USD)", "100"], ["Polymarket shares", "1"], ["Polymarket cost (USD)", "100.000001"]];
  for (const [label, value] of amounts) await risk.getByLabel(label).fill(value);
  // One microdollar above $200 in costs: a loss of $200.000001, not $200.
  await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Neither of your positions pays out", "$0.00", "−$200.000001"));
  await expect(risk.locator(".risk-scenarios tbody tr").nth(3).getByRole("cell")).toHaveText(["$2.00", "−$198.000001"]);
  await expect(risk.locator(".risk-scenarios tbody tr").nth(1).getByRole("cell")).toHaveText(["$1.00", "−$199.000001"]);
  await expect(risk.locator(".risk-scenarios")).not.toContainText("+$");

  await page.getByRole("button", { name: "Jupiter UP", exact: true }).click();
  await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Both of your positions pay out", "$2.00", "−$198.000001"));
  await expect(risk.getByTestId("risk-net")).toHaveClass(/\brisk-negative\b/);

  // The largest amounts stay exact.
  for (const [label, value] of [["Jupiter shares", "99999999"], ["Jupiter cost (USD)", "99999999.999999"],
    ["Polymarket shares", "99999999"], ["Polymarket cost (USD)", "99999999.999999"]] as const) await risk.getByLabel(label).fill(value);
  await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Both of your positions pay out", "$199,999,998.00", "−$1.999998"));
  await page.getByRole("button", { name: "Jupiter DOWN", exact: true }).click();
  await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Neither of your positions pays out", "$0.00", "−$199,999,999.999998"));
  await expectReadable(risk.getByTestId("risk-summary"));
});

test("a single venue paying is named by that venue and by the side the reader holds", async ({ page }) => {
  // Both venues settled UP here; a reader on Jupiter UP and Polymarket DOWN wins on Jupiter alone.
  const market = "https://polymarket.com/event/btc-updown-15m-1796286600";
  await page.goto(`/compare?${new URLSearchParams({ market, recheck: "1", side: "UP" })}`);
  const risk = page.getByRole("region", { name: "Position risk" });
  await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2, { timeout: 60_000 });
  await expect(risk.getByTestId("risk-summary")).toHaveCount(0);
  for (const [label, value] of [["Jupiter shares", "100"], ["Jupiter cost (USD)", "55"], ["Polymarket shares", "100"], ["Polymarket cost (USD)", "47"]] as const) {
    await risk.getByLabel(label).fill(value);
  }
  await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Only your Jupiter UP pays out", "$100.00", "−$2.00"));
  await expect(risk.locator(".risk-verified")).toContainText("Jupiter only");
  await expect(risk.getByTestId("risk-records").locator('[data-leg="primary"]'))
    .toHaveAttribute("href", (await page.getByRole("region", { name: "Jupiter Forecast" })
      .getByRole("link", { name: "Closing price and outcome transaction" }).getAttribute("href"))!);

  await page.getByRole("button", { name: "Jupiter DOWN", exact: true }).click();
  await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Only your Polymarket UP pays out", "$100.00", "−$2.00"));
  await expect(risk.locator(".risk-verified")).toContainText("Polymarket only");
  await expect(risk.getByTestId("risk-records").locator('[data-leg="polymarket"]'))
    .toHaveAttribute("href", (await page.getByRole("region", { name: "Polymarket" })
      .getByRole("link", { name: "Payout transaction" }).getAttribute("href"))!);
});
