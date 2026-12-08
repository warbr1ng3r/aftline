import { expect, test as browserTest, type Locator, type Page } from "@playwright/test";
import { startBuildServer, type BuildServer } from "./position-risk-server";

// Before the close of a window, with a side chosen and all four amounts entered, the card states the worst case as a
// possible one: what could be lost, and under which settlements both positions would pay $0. The window is live
// (one minute after it opened) on the recorded live listing, so no payout is verified and none is claimed.

const phone = { width: 390, height: 844 };
const fields = ["Jupiter shares", "Jupiter cost (USD)", "Polymarket shares", "Polymarket cost (USD)"] as const;
const worst = (loss: string, condition: string, outcome = "both of your positions would pay $0") =>
  `Possible loss ${loss} before fees if ${condition}: ${outcome}.`;

const test = browserTest.extend<{ live: BuildServer }>({
  live: async ({}, use) => {
    const server = await startBuildServer("./tests/browser/fixtures/forecast-import-recovery.cjs", "AFTLINE_TEST_MARKET_PUBLISHED_FILE",
      "live-share-healthy");
    await use(server);
    await server.stop();
  },
});

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires the recorded live window fixture");

async function enter(risk: Locator, values: string[]) {
  for (const [index, label] of fields.entries()) await risk.getByLabel(label).fill(values[index]);
}

// Nothing in an open window states a settlement or a result.
async function expectOnlyPossible(page: Page) {
  await expect(page.getByTestId("outcome-sentence")).toHaveCount(0);
  await expect(page.getByText(/settled (UP|DOWN)/)).toHaveCount(0);
  await expect(page.getByTestId("risk-actual")).toHaveCount(0);
  await expect(page.getByTestId("risk-records")).toHaveCount(0);
  await expect(page.getByTestId("risk-status")).toHaveCount(0);
  await expect(page.getByText("Verified outcome", { exact: true })).toHaveCount(0);
  await expect(page.locator(".risk-verified")).toHaveCount(0);
  await expect(page.getByText(/of your 2 positions pay out/)).toHaveCount(0);
  await expect(page.getByLabel("Hypothetical position payouts")).toHaveCount(0);
}

// Every line of the verdict lies inside its box, the box inside the phone's width, and the page does not scroll sideways.
async function expectReadable(verdict: Locator) {
  expect(await verdict.evaluate(element => {
    const box = element.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(element);
    const lines = [...text.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
    return {
      inside: box.left >= 0 && box.right <= innerWidth && lines.length > 0 &&
        lines.every(line => line.left >= box.left - 1 && line.right <= box.right + 1),
      fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    };
  })).toEqual({ inside: true, fits: true });
}

test("an open window presents the worst case as possible, in the words of the selected sides", async ({ page, live }) => {
  await page.setViewportSize(phone);
  await page.goto(`${live.base}/compare?live=1`);
  await expect(page.getByRole("region", { name: "Matched UTC window" }).getByRole("status")).toHaveText("Live window");
  const risk = page.getByRole("region", { name: "Position risk" });
  const verdict = risk.getByTestId("risk-summary");
  // No amounts, no claim.
  await expect(risk.getByTestId("risk-summary")).toHaveCount(0);
  await expect(risk.getByRole("table", { name: "Payout and net result before fees" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Jupiter DOWN", exact: true })).toHaveAttribute("aria-pressed", "true");

  await enter(risk, ["100", "55", "100", "47"]);
  await expect(verdict).toHaveAttribute("data-state", "possible");
  await expect(risk.getByTestId("risk-possible")).toHaveText(worst("$102.00", "Jupiter settles UP and Polymarket settles DOWN"));
  await expect(risk.getByTestId("risk-loss")).toHaveText("$102.00");
  await expect(risk.getByTestId("risk-loss")).toHaveClass(/\brisk-negative\b/);
  await expect(risk.getByTestId("risk-condition")).toHaveText("Jupiter settles UP and Polymarket settles DOWN");
  await expectOnlyPossible(page);
  await expect(risk.getByRole("table", { name: "Payout and net result before fees" }).getByRole("row")).toHaveCount(5);
  await expectReadable(verdict);
  // The verdict stands above the table it summarizes.
  const table = risk.getByRole("table", { name: "Payout and net result before fees" });
  expect((await verdict.boundingBox())!.y + (await verdict.boundingBox())!.height).toBeLessThanOrEqual((await table.boundingBox())!.y + 1);

  // The sentence follows the selected side.
  await page.getByRole("button", { name: "Jupiter UP", exact: true }).click();
  await expect(risk.getByTestId("risk-possible")).toHaveText(worst("$102.00", "Jupiter settles DOWN and Polymarket settles UP"));
  await expect(risk.getByTestId("risk-condition")).toHaveText("Jupiter settles DOWN and Polymarket settles UP");
  await expect(risk.locator(".risk-possible")).not.toContainText("Jupiter settles UP");

  // A position that costs nothing can lose nothing: the worst case is $0.00, and nothing negative is shown.
  await enter(risk, ["100", "0", "100", "0"]);
  await expect(risk.getByTestId("risk-possible")).toHaveText(worst("$0.00", "Jupiter settles DOWN and Polymarket settles UP"));
  await expect(risk.getByTestId("risk-loss")).toHaveText("$0.00");
  await expect(risk.getByTestId("risk-loss")).not.toHaveClass(/\brisk-negative\b/);
  await expect(risk.locator(".risk-summary")).not.toContainText("−");
  await expect(table).not.toContainText("−");
  await expect(table.getByRole("row", { name: /Neither pays/ }).getByRole("cell")).toHaveText(["$0.00", "$0.00"]);

  // Costs above the most the shares can ever pay: the loss is the full cost, and every scenario stays negative.
  await enter(risk, ["1", "100", "1", "100"]);
  await expect(risk.getByTestId("risk-possible")).toHaveText(worst("$200.00", "Jupiter settles DOWN and Polymarket settles UP"));
  await expect(table.getByRole("row", { name: /Both pay/ }).getByRole("cell")).toHaveText(["$2.00", "−$198.00"]);
  await expect(risk.getByTestId("risk-possible")).toContainText("would");

  // Six decimal places stay exact.
  await enter(risk, ["0.000002", "0.000001", "0.000001", "0.000001"]);
  await expect(risk.getByTestId("risk-possible")).toHaveText(worst("$0.000002", "Jupiter settles DOWN and Polymarket settles UP"));
  await enter(risk, ["99999999", "99999999.999999", "99999999", "99999999.999999"]);
  await expect(risk.getByTestId("risk-possible")).toHaveText(worst("$199,999,999.999998", "Jupiter settles DOWN and Polymarket settles UP"));
  await expectReadable(verdict);

  // Incomplete amounts make no claim at all.
  await risk.getByLabel("Polymarket cost (USD)").fill("");
  await expect(risk.getByTestId("risk-summary")).toHaveCount(0);
  await expect(table).toHaveCount(0);
  await expect(risk.getByRole("status")).toHaveText("Enter positive share counts and both costs, with up to six decimal places.");
  await risk.getByLabel("Jupiter shares").fill("0");
  await expect(risk.getByTestId("risk-summary")).toHaveCount(0);
});

test("the amounts and the possible loss survive a reload of the open window, and nothing turns into a result", async ({ page, live }) => {
  await page.goto(`${live.base}/compare?live=1`);
  const risk = page.getByRole("region", { name: "Position risk" });
  await expect(risk.getByLabel("Jupiter shares")).toBeEditable();
  await enter(risk, ["12.345678", "4.25", "6.5", ".000001"]);
  await expect(risk.getByTestId("risk-possible")).toHaveText(worst("$4.250001", "Jupiter settles UP and Polymarket settles DOWN"));
  await page.reload();
  await expect(risk.getByLabel("Jupiter shares")).toHaveValue("12.345678");
  await expect(risk.getByTestId("risk-possible")).toHaveText(worst("$4.250001", "Jupiter settles UP and Polymarket settles DOWN"));
  await expectOnlyPossible(page);

  // Another browser, which holds neither the amounts nor the window's tab storage, sees no claim.
  const other = await page.context().browser()!.newContext({ viewport: phone });
  try {
    const stranger = await other.newPage();
    await stranger.goto(page.url());
    const theirRisk = stranger.getByRole("region", { name: "Position risk" });
    await expect(theirRisk.getByLabel("Jupiter shares")).toHaveValue("");
    await expect(theirRisk.getByTestId("risk-summary")).toHaveCount(0);
  } finally {
    await other.close();
  }
});

test("the first screen opens an editable example for the same live window", async ({ page, live }) => {
  await page.setViewportSize(phone);
  await page.goto(`${live.base}/compare?live=1`);
  const window = page.getByTestId("window-time");
  const originalWindow = await window.textContent();
  const example = page.getByRole("link", { name: "Try $102 in this window" });
  await expect(example).toBeInViewport({ ratio: 1 });
  await example.click();
  expect(new URL(page.url()).searchParams.get("side")).toBe("DOWN");
  await expect(window).toHaveText(originalWindow!);
  await expect(page.getByTestId("risk-possible")).toHaveText(worst("$102.00", "Jupiter settles UP and Polymarket settles DOWN"));
  await expect(page.getByTestId("risk-possible")).toBeInViewport({ ratio: 1 });
  await expectOnlyPossible(page);

  const cost = page.getByLabel("Jupiter cost (USD)");
  await cost.fill("20");
  await page.reload();
  await expect(cost).toHaveValue("20");
  await expect(page.getByTestId("risk-loss")).toHaveText("$67.00");
});
