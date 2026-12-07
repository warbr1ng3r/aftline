import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import capture from "../fixtures/forecast-receipt-concurrency.json" with { type: "json" };
import card from "../fixtures/world-live-window.json" with { type: "json" };
import { startBuildServer } from "./position-risk-server";

// After the close, while one or both payout proofs are still open, the card states that status plainly, shows nothing
// as an actual result, and keeps the worst case as a possible one — narrowed to what the verified payout already
// settled. Once both payouts are verified, the same place shows the result.

const phone = { width: 390, height: 844 };
const actual = (outcome: string, payout: string, net: string) => `Actual result before fees: ${outcome}. Payout ${payout}, net ${net}.`;
const possible = (loss: string, condition: string, outcome = "both of your positions would pay $0") =>
  `Possible loss ${loss} before fees if ${condition}: ${outcome}.`;

// The captured 04:30–04:45 UTC window of 2026-12-04, settled UP on both venues: a link a judge receives.
const market = `https://jup.ag/prediction/BISON-${capture.receipt.jupiter.market}`;
const receipt = [...capture.receipt.jupiter.proofs, ...capture.receipt.polymarket.proofs]
  .map(({ url }) => new URL(url).pathname.split("/").at(-1)).join(",");
const proofLink = (query: Record<string, string> = {}) => `/compare?${new URLSearchParams({ market, receipt, ...query })}`;

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires the isolated proof fixtures");

async function expectNoResult(page: Page) {
  await expect(page.getByTestId("risk-actual")).toHaveCount(0);
  await expect(page.getByTestId("risk-records")).toHaveCount(0);
  await expect(page.getByText("Verified outcome", { exact: true })).toHaveCount(0);
  await expect(page.locator(".risk-verified")).toHaveCount(0);
  await expect(page.getByText(/of your 2 positions pay out/)).toHaveCount(0);
}

async function expectOnPhone(verdict: Locator) {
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

test("one venue verified and the other's proof unavailable: the verified settlement is stated and the worst case follows it", async ({ page }) => {
  const captured = await startBuildServer("./tests/browser/fixtures/pinned-catalog.cjs", "AFTLINE_TEST_PINNED_CATALOG_MODE_FILE",
    "captured-proof-partial");
  try {
    await page.setViewportSize(phone);
    // The reader holds Jupiter UP and Polymarket DOWN; Jupiter settled UP and paid that side.
    await page.goto(`${captured.base}${proofLink({ side: "UP" })}`);
    const strip = page.getByRole("region", { name: "Matched UTC window" });
    await expect(strip.getByRole("status")).toHaveText("Awaiting proof");
    const risk = page.getByRole("region", { name: "Position risk" });
    await expect(page.getByLabel("Hypothetical position payouts").locator("dd")).toHaveText(["Would pay out", "Payout proof unavailable"]);
    await expect(risk.getByTestId("risk-summary")).toHaveCount(0);
    await risk.getByRole("button", { name: "Try example amounts" }).click();
    const verdict = risk.getByTestId("risk-summary");
    await expect(verdict).toHaveAttribute("data-state", "possible");
    // A confirmed payout can no longer be lost: what remains at risk is the part it does not cover.
    await expect(risk.getByTestId("risk-status")).toHaveText("Jupiter settled UP. The Polymarket payout proof is temporarily unavailable.");
    await expect(risk.getByTestId("risk-possible")).toHaveText(possible("$2.00", "Polymarket settles UP", "only your Jupiter UP would pay out"));
    await expectNoResult(page);
    await expect(risk.locator(".risk-scenarios tbody tr")).toHaveCount(4);
    await expectOnPhone(verdict);

    // The other choice on the Solana venue: Jupiter's confirmed payout pays nothing, so both paying $0 is still possible.
    await page.getByRole("button", { name: "Jupiter DOWN", exact: true }).click();
    await expect(risk.getByTestId("risk-possible")).toHaveText(possible("$102.00", "Polymarket settles DOWN"));
    await expect(risk.locator(".risk-possible")).not.toContainText("Jupiter settles");

    // The confirmed payout is worth only what its shares pay: one share against $57 of costs can still lose $56.
    for (const [label, value] of [["Jupiter shares", "1"], ["Jupiter cost (USD)", "10"]] as const) await risk.getByLabel(label).fill(value);
    await page.getByRole("button", { name: "Jupiter UP", exact: true }).click();
    await expect(risk.getByTestId("risk-possible")).toHaveText(possible("$56.00", "Polymarket settles UP", "only your Jupiter UP would pay out"));
    // A confirmed payout that covers both costs leaves nothing to lose.
    await risk.getByLabel("Jupiter shares").fill("100");
    await expect(risk.getByTestId("risk-possible"))
      .toHaveText("No loss before fees: even if Polymarket settles UP, only your Jupiter UP would pay out, net +$43.00.");
    await expect(risk.getByTestId("risk-loss")).toHaveCount(0);
    await expect(risk.locator(".risk-summary")).not.toContainText("−");
    await expectNoResult(page);
  } finally {
    await captured.stop();
  }
});

test("a rejected proof: the card says that a transaction failed its check and shows no outcome as actual", async ({ page }) => {
  const captured = await startBuildServer("./tests/browser/fixtures/pinned-catalog.cjs", "AFTLINE_TEST_PINNED_CATALOG_MODE_FILE",
    "captured-proof-jupiter-account-conflict");
  try {
    await page.setViewportSize(phone);
    // The reader holds Jupiter DOWN and Polymarket UP. Jupiter's account failed its check; Polymarket settled UP and paid.
    await page.goto(`${captured.base}${proofLink({ side: "DOWN" })}`);
    const strip = page.getByRole("region", { name: "Matched UTC window" });
    await expect(strip.getByRole("status")).toHaveText("Proof rejected");
    const risk = page.getByRole("region", { name: "Position risk" });
    await expect(page.getByLabel("Hypothetical position payouts").locator("dd")).toHaveText(["Payout proof rejected", "Would pay out"]);
    await risk.getByRole("button", { name: "Try example amounts" }).click();
    const verdict = risk.getByTestId("risk-summary");
    await expect(verdict).toHaveAttribute("data-state", "possible");
    await expect(risk.getByTestId("risk-status")).toHaveText("Polymarket settled UP. Not verified: a Jupiter transaction failed its check.");
    await expect(risk.getByTestId("risk-possible")).toHaveText(possible("$2.00", "Jupiter settles UP", "only your Polymarket UP would pay out"));
    await expectNoResult(page);
    await expect(risk.locator(".risk-scenarios tbody tr")).toHaveCount(4);
    await expectOnPhone(verdict);

    // The other choice: Polymarket's confirmed payout pays this reader nothing, so the whole cost stays at risk.
    await page.getByRole("button", { name: "Jupiter UP", exact: true }).click();
    await expect(risk.getByTestId("risk-status")).toHaveText("Polymarket settled UP. Not verified: a Jupiter transaction failed its check.");
    await expect(risk.getByTestId("risk-possible")).toHaveText(possible("$102.00", "Jupiter settles DOWN"));
    await expect(risk.locator(".risk-possible")).not.toContainText("Polymarket settles");

    // Both choices stay possible until the failed check is resolved; the sentence never turns into a result.
    await expectNoResult(page);
  } finally {
    await captured.stop();
  }
});

test("both verified: the card states the result of the captured window with the transactions that recorded it", async ({ page }) => {
  const captured = await startBuildServer("./tests/browser/fixtures/pinned-catalog.cjs", "AFTLINE_TEST_PINNED_CATALOG_MODE_FILE",
    "captured-proof-healthy");
  try {
    await page.setViewportSize(phone);
    // The reader holds Jupiter UP and Polymarket DOWN; both venues settled UP, so Jupiter alone paid.
    await page.goto(`${captured.base}${proofLink({ side: "UP" })}`);
    await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
    const risk = page.getByRole("region", { name: "Position risk" });
    await risk.getByRole("button", { name: "Try example amounts" }).click();
    const verdict = risk.getByTestId("risk-summary");
    await expect(verdict).toHaveAttribute("data-state", "actual");
    await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Only your Jupiter UP pays out", "$100.00", "−$2.00"));
    await expect(risk.getByTestId("risk-status")).toHaveCount(0);
    await expect(risk.getByTestId("risk-possible")).toHaveCount(0);
    await expect(risk.locator(".risk-verified")).toContainText("Jupiter only");
    await expect(risk.getByTestId("risk-records")).toHaveText("Confirmed records: Jupiter Forecast payout record ↗ · Polymarket payout record ↗");
    // The same transaction links the venue cards show.
    await expect(risk.getByTestId("risk-records").locator('[data-leg="primary"]')).toHaveAttribute("href", capture.receipt.jupiter.proofs[1].url);
    await expect(risk.getByTestId("risk-records").locator('[data-leg="polymarket"]')).toHaveAttribute("href", capture.receipt.polymarket.proofs[1].url);
    await expectOnPhone(verdict);
  } finally {
    await captured.stop();
  }
});

test("both payouts unavailable after the close, then verified by the page's own refresh: the card moves from possible to actual", async ({ page }) => {
  const outage = await startBuildServer("./tests/browser/fixtures/forecast-outage.cjs", "AFTLINE_TEST_OUTAGE_FILE", "");
  try {
    await page.setViewportSize(phone);
    const strip = page.getByRole("region", { name: "Matched UTC window" });
    const risk = page.getByRole("region", { name: "Position risk" });
    // The fixture's clock is one second after the reference window closed; every chain read fails while the file exists.
    await page.goto(`${outage.base}/compare?recheck=1`);
    await expect(strip.getByRole("status")).toHaveText("Awaiting proof", { timeout: 60_000 });
    await expect(page.getByText("Proof temporarily unavailable")).toHaveCount(2);
    await expect(page.getByLabel("Hypothetical position payouts").locator("dd")).toHaveText(["Payout proof unavailable", "Payout proof unavailable"]);
    await risk.getByRole("button", { name: "Try example amounts" }).click();
    const verdict = risk.getByTestId("risk-summary");
    await expect(verdict).toHaveAttribute("data-state", "possible");
    await expect(risk.getByTestId("risk-status")).toHaveText("The payout proof is temporarily unavailable.");
    await expect(risk.getByTestId("risk-possible"))
      .toHaveText(possible("$102.00", "Jupiter settles UP and Polymarket settles DOWN"));
    await expectNoResult(page);
    await expect(risk.locator(".risk-scenarios tbody tr")).toHaveCount(4);

    // The reader's chosen side moves the possible loss; the status stays what it is.
    await page.getByRole("button", { name: "Jupiter UP", exact: true }).click();
    await expect(risk.getByTestId("risk-possible")).toHaveText(possible("$102.00", "Jupiter settles DOWN and Polymarket settles UP"));
    await expect(risk.getByTestId("risk-status")).toHaveText("The payout proof is temporarily unavailable.");

    await outage.setMode(undefined);
    await page.getByRole("button", { name: "Refresh finalized proofs ↗" }).click();
    await expect(strip.getByRole("status")).toHaveText("Payouts verified", { timeout: 60_000 });
    // The same card, the same amounts: now the result, because both chains verified it.
    await expect(verdict).toHaveAttribute("data-state", "actual");
    await expect(risk.getByTestId("risk-status")).toHaveCount(0);
    await expect(risk.getByTestId("risk-possible")).toHaveCount(0);
    await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Both of your positions pay out", "$200.00", "+$98.00"));
    await expect(risk.locator(".risk-verified")).toContainText("Both pay");
    await expect(risk.getByTestId("risk-records").getByRole("link")).toHaveCount(2);
    await expect(risk.getByLabel("Jupiter shares")).toHaveValue("100");
    await expect(risk.getByLabel("Polymarket cost (USD)")).toHaveValue("47");
  } finally {
    await outage.stop();
  }
});

// The World–Polymarket card of the 14:45–15:00 UTC window on 2026-12-06. Its live link names the window alone, so the
// World settlement is looked up in the market's finalized history. The wrapper answers that history as it read before
// World's resolver settled: no transaction at or after the close. Polymarket's payout is read from the real chain.
const live = new URLSearchParams((["world", "opening", "window", "condition"] as const).map(name => [name, card.link[name]]));

async function startUnsettledWorld() {
  const directory = await mkdtemp(join(tmpdir(), "aftline-position-risk-unsettled-"));
  const preload = join(directory, "unsettled.cjs");
  await writeFile(preload, `
// The World market's finalized history as it read before its resolver settled: nothing at or after the close.
const { existsSync } = require("node:fs");
const modeFile = process.env.AFTLINE_TEST_UNSETTLED_FILE;
const market = ${JSON.stringify(card.link.world)};
const closesAt = ${Number(card.link.window) + 900};
const inner = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const response = await inner(input, options);
  let call;
  try { call = JSON.parse(options?.body); } catch { return response; }
  if (!existsSync(modeFile) || call?.method !== "getSignaturesForAddress" || call.params?.[0] !== market || !response.ok) return response;
  const body = await response.json();
  if (!Array.isArray(body.result)) return response;
  return Response.json({ ...body, result: body.result.filter(row => typeof row.blockTime !== "number" || row.blockTime < closesAt) });
};
`);
  const server = await startBuildServer(preload, "AFTLINE_TEST_UNSETTLED_FILE", "unsettled");
  const stop = async () => { await server.stop(); await rm(directory, { recursive: true, force: true }); };
  return { ...server, stop };
}

test("the World card: Polymarket verified and the World payout still pending, then verified on refresh", async ({ page }) => {
  const unsettled = await startUnsettledWorld();
  try {
    await page.setViewportSize(phone);
    const strip = page.getByRole("region", { name: "Matched UTC window" });
    const risk = page.getByRole("region", { name: "Position risk" });
    await page.goto(`${unsettled.base}/compare/world?${live}&side=UP`);
    await expect(strip.getByRole("status")).toHaveText("Awaiting proof", { timeout: 60_000 });
    // The reader holds World UP and Polymarket DOWN; Polymarket settled DOWN and paid that side.
    await expect(page.getByLabel("Hypothetical position payouts").locator("dd")).toHaveText(["Awaiting payout proof", "Would pay out"]);
    await risk.getByRole("button", { name: "Try example amounts" }).click();
    const verdict = risk.getByTestId("risk-summary");
    await expect(verdict).toHaveAttribute("data-state", "possible");
    await expect(risk.getByTestId("risk-status")).toHaveText("Polymarket settled DOWN. The World payout is not confirmed yet, so your result is not final.");
    await expect(risk.getByTestId("risk-possible")).toHaveText(possible("$2.00", "World settles DOWN", "only your Polymarket DOWN would pay out"));
    await expectNoResult(page);
    await expectOnPhone(verdict);

    // The other side on the Solana venue: Polymarket's confirmed payout pays nothing, so both paying $0 stays possible.
    await page.getByRole("button", { name: "World DOWN", exact: true }).click();
    await expect(risk.getByTestId("risk-status")).toHaveText("Polymarket settled DOWN. The World payout is not confirmed yet, so your result is not final.");
    await expect(risk.getByTestId("risk-possible")).toHaveText(possible("$102.00", "World settles UP"));

    // The reader's first choice again, for the result that the verified payouts give it.
    await page.getByRole("button", { name: "World UP", exact: true }).click();
    await unsettled.setMode(undefined);
    await page.getByRole("button", { name: "Refresh finalized proofs ↗" }).click();
    await expect(strip.getByRole("status")).toHaveText("Payouts verified", { timeout: 60_000 });
    await expect(strip.locator(".outcome-sentence")).toHaveText("World settled DOWN and Polymarket settled DOWN.");
    await expect(verdict).toHaveAttribute("data-state", "actual");
    await expect(risk.getByTestId("risk-status")).toHaveCount(0);
    await expect(risk.getByTestId("risk-actual")).toHaveText(actual("Only your Polymarket DOWN pays out", "$100.00", "−$2.00"));
    await expect(risk.locator(".risk-verified")).toContainText("Polymarket only");
    await expect(risk.getByTestId("risk-records")).toHaveText("Confirmed records: World payout record ↗ · Polymarket payout record ↗");
    // The World record is the settlement transaction the World card links.
    await expect(risk.getByTestId("risk-records").locator('[data-leg="primary"]'))
      .toHaveAttribute("href", (await page.getByRole("region", { name: "World", exact: true })
        .getByRole("link", { name: /World settlement transaction/ }).getAttribute("href"))!);
    await expect(risk.getByTestId("risk-records").locator('[data-leg="primary"]'))
      .toHaveAttribute("href", `https://explorer.solana.com/tx/${card.link.settlement}`);
    await expect(risk.getByTestId("risk-records").locator('[data-leg="polymarket"]'))
      .toHaveAttribute("href", (await page.getByRole("region", { name: "Polymarket", exact: true })
        .getByRole("link", { name: "Payout transaction" }).getAttribute("href"))!);
    await expectOnPhone(verdict);
  } finally {
    await unsettled.stop();
  }
});
