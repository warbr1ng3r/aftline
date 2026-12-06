import { expect, test } from "@playwright/test";
import records from "../fixtures/world-receipt.json" with { type: "json" };

const params = new URLSearchParams({
  world: "B9Ftaa5UHp1HA2kZoZegHR3FeAxmXdTTPRRZ89mwjSiV",
  opening: records.opening.transaction.signatures[0],
  window: "1796557500",
  condition: "0x012fda4b3bfa994082a6cab60227ddfaf1000000000000000000000000000000",
  settlement: records.payout.transaction.signatures[0],
  report: "0xb23633c403970658de2af775919ccc4baec056a56f26f684e624c1e976241243",
  payout: "0xf0753041584a88987bc034f762cb86d902ba4379886bda2cd009d26bb64ec0e6",
});
// "0" is outside base 58, as a changed letter case can be.
const outside = (text: string) => `0${text.slice(1)}`;

test("refuses a World signature with a letter outside base 58 instead of waiting for it", async ({ page }) => {
  const result = page.getByRole("region", { name: "Matched UTC window" });
  const wrongSettlement = new URLSearchParams(params);
  wrongSettlement.set("settlement", outside(records.payout.transaction.signatures[0]));
  await page.goto(`/compare/world?${wrongSettlement}`);
  await expect(result.getByRole("status")).toHaveText("Proof rejected");
  await expect(page.getByRole("region", { name: "World", exact: true }).getByRole("alert"))
    .toHaveText("Enter a valid World settlement transaction signature.");
  await expect(page.getByRole("button", { name: "Refresh finalized proofs ↗", exact: true })).toHaveCount(0);
  await expect(page.locator(".risk-verified")).toHaveCount(0);

  const wrongOpening = new URLSearchParams(params);
  wrongOpening.set("opening", outside(records.opening.transaction.signatures[0]));
  await page.goto(`/compare/world?${wrongOpening}`);
  await expect(page.locator("main").getByRole("alert")).toHaveText("The World market link is incomplete.");
  await expect(result).toHaveCount(0);
});
