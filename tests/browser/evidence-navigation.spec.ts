import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };

test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });

function expectedRecheck({ jupiter, polymarket }: typeof windows[number]) {
  const query = new URLSearchParams({
    market: `https://jup.ag/prediction/BISON-${jupiter.market}`,
    recheck: "1",
    receipt: [jupiter.openingTransaction, jupiter.settlementTransaction,
      polymarket.reportTransaction, polymarket.settlementTransaction].join(","),
  });
  if (jupiter.outcome !== polymarket.outcome) query.set("side", polymarket.outcome);
  return `/compare?${query}`;
}

const utcTime = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);
const utcDate = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(0, 10);
const journalLinks = [
  { text: "Recheck", venue: undefined },
  { text: "Opening tx", venue: "Jupiter Forecast" },
  { text: "Settlement tx", venue: "Jupiter Forecast" },
  { text: "Market account", venue: "Jupiter Forecast" },
  { text: "Price report tx", venue: "Polymarket" },
  { text: "Payout tx", venue: "Polymarket" },
];
// Links that belong to no window keep the names they show.
const pageLinks = ["Aftline", "Compare", "PREDICT", "Audit", "Receipts", "Download journal JSON",
  "Jupiter DOWN + Polymarket UP", "Jupiter UP + Polymarket DOWN", "All 48 windows", "6 opposite outcomes"];

test("keeps all venue proofs within the journal at 200% browser text size", async ({ browserName, context, page }) => {
  test.skip(browserName !== "chromium", "Uses Chromium's native text-size setting.");
  const cdp = await context.newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
  await page.goto("/evidence?view=opposite");

  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
  const [scrollWidth, clientWidth] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  const table = page.getByRole("table", { name: "Verified BTC settlement windows" });
  await expect(table.getByRole("columnheader")).toHaveCount(3);
  await expect(table.getByRole("rowheader")).toHaveCount(6);
  await expect(table.getByRole("link", { name: /\btx\b/ })).toHaveCount(24);
  const first = table.getByRole("row").nth(1);
  await expect(first.getByRole("cell").nth(0).getByText("Jupiter · Solana", { exact: true })).toBeVisible();
  await expect(first.getByRole("cell").nth(1).getByText("Polymarket · Polygon", { exact: true })).toBeVisible();
  expect(await table.locator("tbody th, tbody td").evaluateAll(cells => cells.every(cell => {
    const bounds = cell.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(cell);
    return Array.from(text.getClientRects()).every(line => line.left >= bounds.left - 1 && line.right <= bounds.right + 1);
  }))).toBe(true);
});

test("finds all six opposing outcomes and returns to the full journal by keyboard", async ({ page }) => {
  await page.goto("/evidence");
  const views = page.getByRole("navigation", { name: "Journal views" });
  const all = views.getByRole("link", { name: "All 48 windows" });
  const opposite = views.getByRole("link", { name: "6 opposite outcomes" });
  const table = page.getByRole("table", { name: "Verified BTC settlement windows" });
  await expect(all).toHaveAttribute("aria-current", "page", { timeout: 3_000 });
  await expect(table.getByRole("row")).toHaveCount(49);
  await expect(table.getByRole("link", { name: /\btx\b/ })).toHaveCount(192);
  // Read each link from the isolated world, as the role and name engines above did: evaluateAll() would run
  // those engines again in the page's JS world, which kills the content process on Firefox 157–159 when an
  // element's ARIA reflection property has already been read from the other world (Bugzilla 2090055).
  const hrefs = await Promise.all((await table.getByRole("link", { name: "Recheck" }).all()).map(link => link.getAttribute("href")));
  expect(hrefs).toHaveLength(windows.length);
  for (const [index, entry] of windows.entries()) {
    expect(hrefs[index], `Recheck identity for UTC epoch ${entry.opensAt}`).toBe(expectedRecheck(entry));
  }

  await all.focus();
  await page.keyboard.press("Tab");
  await expect(opposite).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/evidence\?view=opposite$/);
  await expect(opposite).toHaveAttribute("aria-current", "page");
  await expect(table.getByRole("row")).toHaveCount(7);
  await expect(table.getByRole("link", { name: /\btx\b/ })).toHaveCount(24);

  for (const [time, opensAt, jupiter, polymarket] of [
    ["08:15–08:30", 1796285700, "DOWN", "UP"],
    ["09:00–09:15", 1796288400, "UP", "DOWN"],
    ["11:00–11:15", 1796295600, "UP", "DOWN"],
    ["11:15–11:30", 1796296500, "DOWN", "UP"],
    ["11:30–11:45", 1796297400, "DOWN", "UP"],
    ["16:15–16:30", 1796314500, "UP", "DOWN"],
  ] as const) {
    const row = table.getByRole("row").filter({ hasText: time });
    await expect(row.getByRole("cell").nth(0).getByText(jupiter, { exact: true })).toBeVisible();
    await expect(row.getByRole("cell").nth(1).getByText(polymarket, { exact: true })).toBeVisible();
    const link = row.getByRole("rowheader").getByRole("link", { name: "Recheck" });
    await expect(link).toHaveAttribute("href", expectedRecheck(windows.find(window => window.opensAt === opensAt)!));
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  for (const width of [320, 280]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await table.locator("th, td").evaluateAll(cells => cells.every(cell => {
      const bounds = cell.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(cell);
      return Array.from(text.getClientRects()).every(line => line.left >= bounds.left - 1 && line.right <= bounds.right + 1);
    })), `Journal cell contents fit at ${width}px`).toBe(true);
  }
  await page.setViewportSize({ width: 320, height: 800 });

  const download = page.getByRole("link", { name: "Download journal JSON" });
  await expect(download).toHaveAttribute("href", "/api/evidence/btc-windows", { timeout: 3_000 });
  const response = await page.request.get("/api/evidence/btc-windows");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toMatch(/^application\/json(?:;|$)/i);

  await download.focus();
  const downloading = page.waitForEvent("download");
  await page.keyboard.press("Enter");
  const file = await downloading;
  expect(file.suggestedFilename()).toBe("aftline-btc-windows.json");
  expect(JSON.parse(await readFile(await file.path(), "utf8"))).toEqual(windows);
  await expect(page).toHaveURL(/\/evidence\?view=opposite$/);

  await all.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/evidence$/);
  await expect(table.getByRole("row")).toHaveCount(49);
});

test("names the window of every journal link for assistive technology", async ({ page }) => {
  const table = page.getByRole("table", { name: "Verified BTC settlement windows" });
  const opposite = windows.filter(window => window.jupiter.outcome !== window.polymarket.outcome);
  for (const [path, entries] of [["/evidence?view=opposite", opposite], ["/evidence", windows]] as const) {
    await page.goto(path);
    await expect(table.getByRole("row")).toHaveCount(entries.length + 1);
    for (const name of pageLinks) await expect(page.getByRole("link", { name, exact: true })).toHaveCount(1);
    const names = new Set<string>();
    for (const [index, entry] of entries.entries()) {
      const row = table.getByRole("row").nth(index + 1);
      const date = utcDate(entry.opensAt);
      const time = `${utcTime(entry.opensAt)}–${utcTime(entry.opensAt + 900)}`;
      await expect(row.locator(".evidence-time")).toHaveText(time);
      const links = await row.getByRole("link").all();
      // One read per link, from the isolated world: evaluateAll() and allTextContents() on a role locator run in the
      // page's world, which crashes Firefox 157–159 on a page with aria-labelledby (Bugzilla 2090055).
      const visible = [];
      for (const link of links) visible.push((await link.textContent())!.trim());
      const named = [...(await row.ariaSnapshot()).matchAll(/\blink "((?:[^"\\]|\\.)*)"/g)].map(([, name]) => name);
      expect(named).toHaveLength(6);
      expect(visible).toEqual(journalLinks.map(({ text }) => `${text} ↗`));
      for (const [position, name] of named.entries()) {
        // The arrow is decoration; the words before it are what a sighted reader matches to the name.
        const label = visible[position].slice(0, -" ↗".length);
        expect(name.startsWith(label), `${label} of ${time} starts its accessible name`).toBe(true);
        expect(name, `${label} of ${time} names its row's window`).toContain(`${date} ${time} UTC`);
      }
      expect(new Set(named).size, `Link names are distinct in the ${time} row`).toBe(named.length);
      expect(named).toEqual(journalLinks.map(({ text, venue }) =>
        [text, venue, `${date} ${time} UTC`].filter(Boolean).join(", ")));
      for (const name of named) names.add(name);
    }
    expect(names.size, `Link names are distinct across ${entries.length} rows`).toBe(6 * entries.length);
  }
});

const featuredCases = [
  { opensAt: 1796314500, window: "16:15–16:30", jupiter: "DOWN", polymarket: "UP" },
  { opensAt: 1796297400, window: "11:30–11:45", jupiter: "UP", polymarket: "DOWN" },
] as const;

async function checkFeaturedCases(page: Page, hydrated = false) {
  for (const { window, jupiter, polymarket } of featuredCases) {
    await page.goto("/evidence");
    const link = page.getByRole("link", { name: `Jupiter ${jupiter} + Polymarket ${polymarket}`, exact: true });
    await link.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText(window);
    expect(new URL(page.url()).searchParams.get("side")).toBe(jupiter);
    expect(new URL(page.url()).hash).toBe("#opposing-positions");
    await expect(page.locator("#opposing-positions")).toBeInViewport();
    if (hydrated) await expect(page.getByRole("button", { name: "Copy comparison link" })).toBeVisible();
    await expect(page.getByRole("button", { name: `Jupiter ${jupiter}`, exact: true })).toHaveAttribute("aria-pressed", "true");
    const payouts = page.getByLabel("Hypothetical position payouts");
    await expect(payouts).toBeVisible();
    await expect(payouts.locator("dt")).toHaveText([`Your Jupiter Forecast ${jupiter}`, `Your Polymarket ${polymarket}`]);
    await expect(payouts.locator("dd")).toHaveText(["Would pay $0", "Would pay $0"]);
    await expect(page.getByText("0 of your 2 positions pay out")).toBeVisible();
  }
}

test("opens both featured zero-paying positions from the journal without JavaScript", async ({ page }) => {
  await checkFeaturedCases(page);
});

test.describe("journal with JavaScript", () => {
  test.use({ javaScriptEnabled: true });

  test("opens the featured journal positions despite a conflicting saved selection", async ({ page }) => {
    const previousChoices = featuredCases.map(({ opensAt, polymarket }) => ({
      market: windows.find(entry => entry.opensAt === opensAt)!.jupiter.market, side: polymarket,
    }));
    await page.addInitScript(choices => {
      for (const { market, side } of choices) sessionStorage.setItem(`aftline:forecast-side:${market}`, side);
    }, previousChoices);
    await checkFeaturedCases(page, true);
  });
});

test("rechecks a divergent row and shows the two zero-paying positions without JavaScript", async ({ page }) => {
  const entry = windows.find(window => window.opensAt === 1796297400)!;
  await page.goto("/evidence?view=opposite");
  const row = page.getByRole("rowheader").filter({ hasText: "11:30–11:45" });
  const recheck = row.getByRole("link", { name: "Recheck" });
  await recheck.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new URL(expectedRecheck(entry), page.url()).href);
  await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("11:30–11:45");

  await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
  const jupiter = page.getByRole("region", { name: "Jupiter Forecast" });
  const polymarket = page.getByRole("region", { name: "Polymarket" });
  await expect(jupiter.getByRole("link", { name: "Opening price transaction" }))
    .toHaveAttribute("href", `https://explorer.solana.com/tx/${entry.jupiter.openingTransaction}`);
  await expect(jupiter.getByRole("link", { name: "Closing price and outcome transaction" }))
    .toHaveAttribute("href", `https://explorer.solana.com/tx/${entry.jupiter.settlementTransaction}`);
  await expect(polymarket.getByRole("link", { name: "Price report transaction" }))
    .toHaveAttribute("href", `https://polygon.blockscout.com/tx/${entry.polymarket.reportTransaction}`);
  await expect(polymarket.getByRole("link", { name: "Payout transaction" }))
    .toHaveAttribute("href", `https://polygon.blockscout.com/tx/${entry.polymarket.settlementTransaction}`);

  await expect(page.getByRole("button", { name: "Jupiter UP", exact: true })).toHaveAttribute("aria-pressed", "true");
  const positions = page.getByLabel("Hypothetical position payouts");
  await expect(positions.locator("dt")).toHaveText(["Your Jupiter Forecast UP", "Your Polymarket DOWN"]);
  await expect(positions.locator("dd")).toHaveText(["Would pay $0", "Would pay $0"]);
  await expect(page.getByText("0 of your 2 positions pay out")).toBeVisible();
  await expect(page.getByTestId("combined-payout")).toContainText("$0 + $0");
  await expect(page.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);
});
