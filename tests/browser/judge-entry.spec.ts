import { expect, test, type Locator, type Page } from "@playwright/test";

test.use({ viewport: { width: 320, height: 568 } });

async function openByKeyboard(page: Page, link: Locator) {
  await link.focus();
  await expect(link).toBeFocused();
  await page.keyboard.press("Enter");
}

test("keeps all primary navigation links in view at the supported minimum width", async ({ page }) => {
  await page.setViewportSize({ width: 280, height: 568 });
  await page.goto("/evidence?view=opposite");
  const nav = page.getByRole("navigation", { name: "Primary" });
  const compare = nav.getByRole("link", { name: "Compare" });
  await compare.focus();
  for (const name of ["PREDICT", "Audit", "Receipts"]) {
    const link = nav.getByRole("link", { name, exact: true });
    await expect(link).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
  }
});

test("keeps landing actions and navigation in view at 200% browser text size", async ({ browser, browserName }) => {
  test.skip(browserName !== "chromium", "Uses Chromium's native text-size setting.");
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 568 } });
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
    await page.goto("/");
    const header = page.getByRole("banner");
    const hero = page.getByRole("region", { name: "Check the risk of a BTC hedge" });
    const links = [
      ...["Aftline", "Compare", "PREDICT", "Audit", "Receipts"].map(name => header.getByRole("link", { name, exact: true })),
      ...["Open live BTC window", "Try the $102 example", "Review opposing outcomes", "Watch the 31-second pitch"]
        .map(name => hero.getByRole("link", { name, exact: true })),
    ];
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
    for (const link of links) {
      await page.keyboard.press("Tab");
      await expect(link).toBeFocused();
      expect(await link.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(element);
        const outline = parseFloat(outlineWidth) + parseFloat(outlineOffset);
        return outlineStyle === "solid" && bounds.left - outline >= 0
          && bounds.right + outline <= document.documentElement.clientWidth;
      })).toBe(true);
    }
    await page.keyboard.press("Tab");
    await expect(hero.getByRole("textbox", { name: "Market link" })).toBeFocused();
    expect(await page.evaluate(() => scrollX === 0 && document.documentElement.scrollWidth <= document.documentElement.clientWidth))
      .toBe(true);
  } finally {
    await context.close();
  }
});

test("opens live and verified BTC evidence directly from the landing with a keyboard", async ({ page, request }) => {
  await page.goto("/");
  const hero = page.getByRole("region", { name: "Check the risk of a BTC hedge" });
  const live = hero.getByRole("link", { name: "Open live BTC window" });
  const journal = hero.getByRole("link", { name: "Review opposing outcomes" });
  const walkthrough = hero.getByRole("link", { name: "Watch the 31-second pitch" });
  const sample = hero.getByRole("link", { name: "Try the $102 example" });
  const marketLink = hero.getByRole("textbox", { name: "Market link" });
  await expect(live).toHaveAttribute("href", "/compare?live=1", { timeout: 3_000 });
  await expect(hero.getByRole("button", { name: "Find matching market" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Try a real market" })).toHaveAttribute("href", "/try");
  await expect(page.getByRole("link", { name: "Create a market" })).toHaveAttribute("href", "/create");
  await expect(page.getByRole("link", { name: "Audit a settled market" })).toHaveAttribute("href", "/audit");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  for (const link of [live, sample, journal, walkthrough]) {
    await expect(link).toBeInViewport({ ratio: 1 });
  }

  await live.focus();
  for (const next of [sample, journal, walkthrough, marketLink]) {
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
  }
  await openByKeyboard(page, live);
  await expect(page).toHaveURL(/\/compare(?:\/world)?\?/);
  const liveComparison = new URL(page.url());
  if (liveComparison.pathname === "/compare/world") {
    expect(liveComparison.searchParams.get("window")).toMatch(/^\d{10}$/);
    expect(liveComparison.searchParams.get("condition")).toMatch(/^0x[0-9a-f]{64}$/);
    await expect(page.getByRole("heading", { name: "World and Polymarket" })).toBeVisible();
  } else {
    expect(liveComparison.searchParams.get("market")).toMatch(/^https:\/\/polymarket\.com\/event\/btc-updown-15m-\d+$/);
  }

  await page.goto("/");
  await openByKeyboard(page, sample);
  await expect(page.getByTestId("combined-payout")).toContainText("$0 + $0");
  await expect(page.getByTestId("risk-net")).toHaveText("−$102.00");
  await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);

  await page.goto("/");
  await openByKeyboard(page, journal);
  await expect(page).toHaveURL(/\/evidence\?view=opposite$/);
  const table = page.getByRole("table", { name: "Verified BTC settlement windows" });
  await expect(table.getByRole("rowheader")).toHaveCount(6);
  await expect(table.getByRole("link", { name: /\btx\b/ })).toHaveCount(24);

  await page.goto("/");
  await openByKeyboard(page, walkthrough);
  await expect(page).toHaveURL(/\/walkthrough\?v=102-example$/);
  const video = page.getByLabel("Aftline $102 pitch");
  await expect(video).toBeVisible();
  await expect(video.locator("source")).toHaveAttribute("src", "/pitch-102.mp4");
  await expect(video.locator("track")).toHaveAttribute("src", "/pitch-102.en.vtt");
  const clip = await request.fetch("/pitch-102.mp4", { method: "HEAD" });
  expect(clip.ok()).toBe(true);
  expect(clip.headers()["content-type"]).toContain("video/mp4");
  await openByKeyboard(page, page.getByRole("link", { name: "Open the recorded live window" }));
  await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
  await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("20:30–20:45");
  await expect(page.getByText("1 of your 2 positions pay out")).toBeVisible();
  await expect(page.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);
});
