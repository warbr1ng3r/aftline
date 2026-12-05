import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import paused from "../../app/evidence/btc-windows-2026-12-05.json" with { type: "json" };
import { accountsReadAt, seriesFirstOpensAt, seriesWindows } from "../../app/evidence/jupiter-series-pause";

type Entry = (typeof paused)[number];
test.use({ viewport: { width: 320, height: 800 } });

const heading = "Last windows before Jupiter's series paused";
const utcTime = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);
const utcDate = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(0, 10);
const day = (seconds: number, withYear = false) => new Date(seconds * 1_000)
  .toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric", ...(withYear ? { year: "numeric" } : {}) });
const first = paused[0].opensAt;
const last = paused.at(-1)!.opensAt;
const readAt = Date.parse(accountsReadAt) / 1_000;
const lastWindow = `${utcTime(last)}–${utcTime(last + 900)}`;
const sentence = `${day(first, true)} · ${utcTime(first)}–${utcTime(last + 900)} UTC · ${paused.length} consecutive windows with both payouts verified. ` +
  `Jupiter Forecast's issuer program has created no BTC 15-minute market since the window that opened at ${utcTime(last)} UTC on ${day(last)} ` +
  `(the issuer's accounts were read at ${utcTime(readAt)} UTC on ${day(readAt, true)}).`;
// The sentence on the run before the pause names the same read and no time of its own: its count with a thousands separator,
// its two dates with the year.
const run = `Until that window the series had no gap: the same read holds a BTC 15-minute market for each of the ` +
  `${seriesWindows.toLocaleString("en-US")} windows that opened from ${utcTime(seriesFirstOpensAt)} UTC on ${day(seriesFirstOpensAt, true)} to ` +
  `${utcTime(last)} UTC on ${day(last, true)}.`;
const comparison = `/compare?market=${encodeURIComponent(`https://polymarket.com/event/btc-updown-15m-${last}`)}`;
const journal = "/api/evidence/btc-windows-2026-12-05";

function expectedRecheck({ jupiter, polymarket }: Entry) {
  const query = new URLSearchParams({
    market: `https://jup.ag/prediction/BISON-${jupiter.market}`,
    recheck: "1",
    receipt: [jupiter.openingTransaction, jupiter.settlementTransaction,
      polymarket.reportTransaction, polymarket.settlementTransaction].join(","),
  });
  if (jupiter.outcome !== polymarket.outcome) query.set("side", polymarket.outcome);
  return `/compare?${query}`;
}

const block = (page: Page) => page.getByRole("region", { name: heading });
const table = (page: Page) => block(page).getByRole("table", { name: "BTC settlement windows before Jupiter's series paused" });
const firstJournal = (page: Page) => page.getByRole("table", { name: "Verified BTC settlement windows" });
const download = (page: Page) => block(page).getByRole("link", { name: "Download the December 5 journal JSON", exact: true });

// Each row shows its window and both outcomes and carries six links: the recheck, Jupiter's two transactions and
// market account, and Polymarket's two transactions. Texts and attributes are read one locator at a time, which also
// works without JavaScript, where innerText is empty.
async function expectRow(row: Locator, entry: Entry) {
  const window = `${utcTime(entry.opensAt)}–${utcTime(entry.opensAt + 900)}`;
  expect(await row.locator(".evidence-time").textContent()).toBe(window);
  await expect(row.getByRole("cell").nth(0).locator(".outcome")).toHaveText(entry.jupiter.outcome);
  await expect(row.getByRole("cell").nth(1).locator(".outcome")).toHaveText(entry.polymarket.outcome);
  const links = row.getByRole("link");
  await expect(links).toHaveCount(6);
  const expected: [string, string, string][] = [
    ["Recheck", "", expectedRecheck(entry)],
    ["Opening tx", "Jupiter Forecast", `https://explorer.solana.com/tx/${entry.jupiter.openingTransaction}`],
    ["Settlement tx", "Jupiter Forecast", `https://explorer.solana.com/tx/${entry.jupiter.settlementTransaction}`],
    ["Market account", "Jupiter Forecast", `https://explorer.solana.com/address/${entry.jupiter.market}`],
    ["Price report tx", "Polymarket", `https://polygonscan.com/tx/${entry.polymarket.reportTransaction}`],
    ["Payout tx", "Polymarket", `https://polygonscan.com/tx/${entry.polymarket.settlementTransaction}`],
  ];
  for (const [position, [label, venue, href]] of expected.entries()) {
    await expect(links.nth(position)).toHaveText(`${label} ↗`);
    await expect(links.nth(position)).toHaveAttribute("href", href);
    await expect(links.nth(position)).toHaveAccessibleName([label, venue, `${utcDate(entry.opensAt)} ${window} UTC`].filter(Boolean).join(", "));
  }
}

async function expectBlock(page: Page) {
  await expect(block(page).getByRole("heading", { level: 2 })).toHaveText(heading);
  expect(await block(page).locator("p").first().textContent()).toBe(sentence);
  expect(await block(page).locator("p").nth(1).textContent()).toBe(run);
  await expect(block(page).getByRole("link", { name: `Open the ${lastWindow} UTC comparison ↗`, exact: true }))
    .toHaveAttribute("href", comparison);
  await expect(download(page)).toHaveAttribute("href", journal);
  await expect(download(page)).toHaveAttribute("download", "aftline-btc-windows-2026-12-05.json");
  await expect(table(page).getByRole("columnheader")).toHaveCount(3);
  await expect(table(page).getByRole("row")).toHaveCount(paused.length + 1);
  await expect(table(page).getByText("Outcomes differ")).toHaveCount(0);
  for (const [index, entry] of paused.entries()) await expectRow(table(page).getByRole("row").nth(index + 1), entry);
}

// How a row lies and is styled: each cell's place relative to the row's first cell, and the styles a row of the block
// must share with a row of the first journal.
const rowLayout = (row: Locator) => row.evaluate(element => {
  const cells = [...(element as HTMLTableRowElement).cells];
  const boxes = cells.map(cell => cell.getBoundingClientRect());
  const row = getComputedStyle(element);
  return {
    display: row.display, columns: row.gridTemplateColumns, background: row.backgroundColor,
    link: getComputedStyle(element.querySelector("a")!).fontSize,
    cells: cells.map((cell, index) => ({
      x: Math.round(boxes[index].left - boxes[0].left), y: Math.round(boxes[index].top - boxes[0].top),
      padding: getComputedStyle(cell).padding, border: getComputedStyle(cell).borderTopWidth,
    })),
  };
});

test("lists the last five windows before the pause with both payouts and their links, and serves their journal", async ({ page }) => {
  await page.goto("/evidence");
  await expectBlock(page);
  await expect(firstJournal(page).getByRole("row")).toHaveCount(49);
  await expect(page.getByRole("link", { name: "Download journal JSON", exact: true })).toHaveCount(1);

  // The block's rows lie like the first journal's rows: stacked here, side by side on a wide screen.
  const journalRow = page.locator(".evidence-journal tbody tr:not(.different-outcomes)").first();
  const blockRow = page.locator(".evidence-pause tbody tr").first();
  const stacked = await rowLayout(journalRow);
  expect(stacked.display).toBe("grid");
  expect(stacked.cells.map(cell => cell.x)).toEqual([0, 0, 0]);
  expect(stacked.cells[0].y).toBeLessThan(stacked.cells[1].y);
  expect(stacked.cells[1].y).toBeLessThan(stacked.cells[2].y);
  expect(await rowLayout(blockRow)).toEqual(stacked);
  await page.setViewportSize({ width: 1280, height: 900 });
  const wide = await rowLayout(journalRow);
  expect(wide.display).toBe("table-row");
  expect(wide.cells.map(cell => cell.y)).toEqual([0, 0, 0]);
  expect(wide.cells[0].x).toBeLessThan(wide.cells[1].x);
  expect(wide.cells[1].x).toBeLessThan(wide.cells[2].x);
  expect(await rowLayout(blockRow)).toEqual(wide);
  await page.setViewportSize({ width: 320, height: 800 });

  const response = await page.request.get(journal);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toMatch(/^application\/json(?:;|$)/i);
  expect(await response.json()).toEqual(paused);
  await download(page).focus();
  const downloading = page.waitForEvent("download");
  await page.keyboard.press("Enter");
  const file = await downloading;
  expect(file.suggestedFilename()).toBe("aftline-btc-windows-2026-12-05.json");
  expect(JSON.parse(await readFile(await file.path(), "utf8"))).toEqual(paused);
  await expect(page).toHaveURL(/\/evidence$/);
});

test("rechecks the last window from the block and verifies both of its payouts", async ({ page }) => {
  await page.goto("/evidence");
  const entry = paused.at(-1)!;
  const recheck = table(page).getByRole("rowheader").filter({ hasText: lastWindow }).getByRole("link", { name: "Recheck" });
  await recheck.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new URL(expectedRecheck(entry), page.url()).href);
  await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText(lastWindow);
  await expect(page.getByTestId("settlement-status")).toHaveText("Payouts verified");
  await expect(page.getByTestId("outcome-sentence"))
    .toHaveText(`Jupiter Forecast settled ${entry.jupiter.outcome} and Polymarket settled ${entry.polymarket.outcome}.`);
  await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
});

test("shows the block below the view of the opposite outcomes, with a download whose name is its own", async ({ page }) => {
  await page.goto("/evidence?view=opposite");
  await expect(firstJournal(page).getByRole("row")).toHaveCount(7);
  await expect(block(page)).toHaveCount(1);
  await expect(block(page).getByRole("row")).toHaveCount(6);
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(["Open a window with one of these pairs of positions selected, where both would pay $0", "Last windows before Jupiter's series paused"]);
  // The link to the block stands alone on the last line of the intro, and the download stands in the line of the journal's
  // date (two cold readers read "Download journal JSON · A second block below holds …" as one sentence).
  const jumpLine = page.getByRole("link", { name: "A second block below holds the last five windows before Jupiter's series paused on December 5." }).locator("..");
  await expect(jumpLine).toHaveText("A second block below holds the last five windows before Jupiter's series paused on December 5.");
  await expect(page.locator(".intro").getByRole("link", { name: "Download journal JSON", exact: true })).toHaveCount(1);
  await expect(page.getByText("the window was verified after a retry.", { exact: false })).not.toContainText("Download journal JSON");
  // The first journal's download is still the only link whose name contains these words.
  await expect(page.getByRole("link", { name: "Download journal JSON" })).toHaveCount(1);
  await expect(download(page)).toHaveCount(1);
});

test("jumps from the journal's intro to the block below the 48 rows", async ({ page }) => {
  await page.goto("/evidence");
  const jump = page.getByRole("link", { name: "A second block below holds the last five windows before Jupiter's series paused on December 5." });
  await expect(jump).toHaveAttribute("href", "#last-windows-before-the-pause");
  await jump.click();
  await expect(page).toHaveURL(/#last-windows-before-the-pause$/);
  // Chromium leaves a fraction of a pixel of the heading outside the viewport after the jump.
  await expect(block(page).getByRole("heading", { level: 2 })).toBeInViewport({ ratio: 0.99 });
});

test.describe("the block without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("shows the same heading, sentence, rows and links", async ({ page }) => {
    await page.goto("/evidence");
    await expectBlock(page);
    await expect(firstJournal(page).getByRole("row")).toHaveCount(49);
  });
});
