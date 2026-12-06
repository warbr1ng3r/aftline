import { expect, test } from "@playwright/test";
import card from "../fixtures/world-live-window.json" with { type: "json" };

test("refuses a changed World card and verifies none of its payouts", async ({ page }) => {
  const strip = page.getByRole("region", { name: "Matched UTC window" });
  const alert = page.getByRole("main").getByRole("alert");
  const payouts = page.getByLabel("Hypothetical position payouts");
  const verified = page.locator(".risk-verified");
  const world = page.getByRole("region", { name: "World", exact: true });
  const polymarket = page.getByRole("region", { name: "Polymarket", exact: true });
  const notSettlement = "This transaction is not the finalized settlement for this World market.";
  // Each change replaces fields of the valid card with records of the next window (15:00–15:15 UTC) from the same venue,
  // except the later transaction, which follows this World market's settlement in its history. The venue is the one whose
  // proof is refused; a link that names another market or window is refused as a whole.
  const changes = [
    [{ opening: card.nextWindow.opening }, undefined, "This transaction did not create the specified World market."],
    [{ window: card.nextWindow.window }, undefined, "The World market does not match this BTC window."],
    [{ settlement: card.nextWindow.settlement }, "World", notSettlement],
    [{ settlement: card.laterTransaction }, "World", notSettlement],
    [{ report: card.link.payout, payout: card.link.report }, "Polymarket", "The transaction does not contain the expected Polymarket event."],
    [{ payout: card.nextWindow.payout }, "Polymarket", "This transaction belongs to a different Polymarket condition."],
  ] as const;

  for (const [change, venue, refusal] of changes) {
    const link = new URLSearchParams(card.link);
    for (const [name, value] of Object.entries(change)) link.set(name, value);
    await page.goto(`/compare/world?${link}`);
    await expect(alert).toHaveText(refusal);
    await expect(page.getByText("Payouts verified")).toHaveCount(0);

    if (!venue) {
      await expect(strip).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Try example amounts" })).toHaveCount(0);
      await expect(verified).toHaveCount(0);
      continue;
    }
    // The other venue keeps its own proof, and only that proof pays out.
    const other = venue === "World" ? "Polymarket" : "World";
    const panels = { World: world, Polymarket: polymarket };
    await expect(strip.getByRole("status")).toHaveText("Proof rejected");
    await expect(strip.locator(".outcome-sentence")).toHaveCount(0);
    await expect(panels[venue].locator(".proof-confirmed")).toHaveCount(0);
    await expect(panels[other].locator(".proof-confirmed")).toHaveText(other === "World"
      ? "Recorded payout ratios · Up 0% · Down 100%" : "Recorded payout ratios · DOWN 100%");
    await expect(payouts.locator("dd")).toHaveText(venue === "World"
      ? ["Payout proof rejected", "Would pay $0"] : ["Would pay out", "Payout proof rejected"]);
    // The share control is a link until the page runs its scripts, which the risk table's button needs.
    await expect(strip.getByRole("button", { name: "Copy market link" })).toBeVisible();
    await page.getByRole("button", { name: "Try example amounts" }).click();
    await expect(page.locator(".risk-scenarios tbody tr")).toHaveCount(4);
    await expect(verified).toHaveCount(0);
  }
});
