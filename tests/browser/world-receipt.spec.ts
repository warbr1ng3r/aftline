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
  side: "UP",
});

test("checks the pinned proof from both chains and refuses another World market's payout", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/compare/world?${params}`);
  const result = page.getByRole("region", { name: "Matched UTC window" });
  await expect(result.getByRole("status")).toHaveText("Payouts verified");
  await expect(result).toContainText("World settled DOWN and Polymarket settled DOWN.");
  await expect(result).toContainText("The two recorded price pairs match to 11 decimal places.");
  const world = page.getByRole("region", { name: "World", exact: true });
  await expect(world.locator(".proof-prices dd")).toHaveText(["$45,079.85", "$44,960.30"]);
  await expect(world.locator(".proof-prices dd").first()).toHaveAttribute("title", "$45,079.85484069129");
  await expect(world).toContainText("Prices recorded by World’s resolver imply DOWN. The signed payout matches that direction.");
  await expect(page.getByRole("link", { name: /World settlement transaction/ })).toHaveAttribute("href",
    `https://explorer.solana.com/tx/${params.get("settlement")}`);
  const creation = records.opening.transaction.message.instructions.find(instruction =>
    instruction.programId === "prediCtPZCttYMvm2W3PtxmMxLmT1dtN7riU6Cxh6tM" && "accounts" in instruction);
  expect(creation?.accounts?.[3]).toBeTruthy();
  await expect(page.getByRole("link", { name: /World’s published rule for this window/ })).toHaveAttribute("href",
    `https://m.world.xyz/${creation?.accounts?.[3]}`);
  await page.getByRole("button", { name: "Try example amounts" }).click();
  await expect(page.locator(".risk-verified")).toContainText("Polymarket only");
  await expect(page.locator(".risk-verified td")).toHaveText(["$100.00", "−$2.00"]);

  const wrong = new URLSearchParams(params);
  wrong.set("settlement", records.foreign.transaction.signatures[0]);
  await page.goto(`/compare/world?${wrong}`);
  await expect(result.getByRole("status")).toHaveText("Proof rejected");
  await expect(page.getByRole("region", { name: "World", exact: true }).getByRole("alert"))
    .toContainText("not the finalized settlement for this World market");
  await expect(page.locator(".risk-verified")).toHaveCount(0);
});
