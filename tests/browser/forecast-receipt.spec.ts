import { expect, test } from "@playwright/test";
import { allowClipboard } from "./fixtures/clipboard";

test("resolves the live market when the link is opened", async ({ page, request }) => {
  await page.goto("/compare");
  const liveLink = page.getByRole("link", { name: "Open live window" });
  await expect(liveLink).toHaveAttribute("href", "/compare?live=1", { timeout: 3_000 });

  const quarterHour = () => Math.floor(Date.now() / 900_000) * 900;
  const before = quarterHour();
  const response = await request.get("/compare?live=1", { maxRedirects: 0 });
  const after = quarterHour();
  expect(response.status()).toBe(307);
  const pinned = new URL(response.headers().location, response.url());
  expect(pinned.pathname).toBe("/compare");
  expect([before, after].map(open => `https://polymarket.com/event/btc-updown-15m-${open}`))
    .toContain(pinned.searchParams.get("market"));
});

test("remembers a position across reloads for its own market", async ({ page }) => {
  const scripts = Promise.withResolvers<void>();
  await page.route("**/_next/static/**/*.js", async route => {
    await scripts.promise;
    await route.continue();
  });
  const position = page.getByRole("button", { name: "Jupiter UP", exact: true });
  try {
    await page.goto("/compare", { waitUntil: "commit" });
    await page.getByText("Check opposing positions", { exact: true }).click();
    await expect(position).toBeEnabled({ timeout: 3_000 });
    await expect(page.locator(".position-check form")).toHaveAttribute("action", "/compare#opposing-positions");
  } finally {
    scripts.resolve();
  }
  await expect(page.getByRole("button", { name: "Copy receipt link", exact: true })).toBeVisible();
  await position.click();
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();
  await expect(page).toHaveURL(url => !url.searchParams.has("side"));

  await page.reload();
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible({ timeout: 3_000 });

  const otherCase = page.getByRole("link", { name: "Other $0 + $0 case" });
  await otherCase.click();
  await page.getByText("Check opposing positions", { exact: true }).click();
  await expect(page.getByText("0 of your 2 positions pay out")).toBeVisible();
  await page.getByRole("button", { name: "Jupiter DOWN", exact: true }).click();
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();

  await otherCase.click();
  await expect(page.getByRole("button", { name: "Jupiter UP", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("keeps the chosen position through a reload when browser storage is blocked", async ({ page }) => {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("aftline:forecast-side:")) throw new DOMException("Storage blocked", "SecurityError");
      setItem.call(this, key, value);
    };
  });
  await page.goto("/compare");
  await expect(page.getByRole("button", { name: "Copy receipt link", exact: true })).toBeVisible();
  await page.getByText("Check opposing positions", { exact: true }).click();
  await page.getByRole("button", { name: "Jupiter UP", exact: true }).click();
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();

  await page.reload();
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible({ timeout: 3_000 });
  await expect(page).toHaveURL(url => url.searchParams.get("side") === "UP");
  await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("16:15–16:30");
});

test("shares the chosen sides in the same window with a different browser", async ({ browser, browserName, page }) => {
  await allowClipboard(page.context(), browserName);
  const receiver = await browser.newContext({ viewport: { width: 320, height: 568 } });
  try {
    await allowClipboard(receiver, browserName);
    const shared = await receiver.newPage();
    for (const [path, interval, jupiter, polymarket] of [
      ["/compare", "16:15–16:30", "UP", "DOWN"],
      ["/compare?example=reverse", "11:30–11:45", "DOWN", "UP"],
    ]) {
      await page.goto(path);
      await page.getByText("Check opposing positions", { exact: true }).click();
      await page.getByRole("button", { name: `Jupiter ${jupiter}`, exact: true }).click();
      const copy = page.getByRole("button", { name: "Copy comparison link" });
      await expect(copy).toBeVisible({ timeout: 3_000 });
      await copy.click();
      await expect(page.getByRole("button", { name: "Link copied" })).toBeVisible();
      const url = new URL(await page.evaluate(() => navigator.clipboard.readText()));
      expect(url.pathname).toBe("/compare");
      expect(url.searchParams.get("side")).toBe(jupiter);
      expect(url.hash).toBe("#opposing-positions");

      await shared.goto(new URL(path, url).href);
      await shared.getByText("Check opposing positions", { exact: true }).click();
      await shared.getByRole("button", { name: `Jupiter ${polymarket}`, exact: true }).click();
      await expect(shared.getByText("0 of your 2 positions pay out")).toBeVisible();
      await shared.goto(url.href);
      await expect(shared.getByRole("region", { name: "Matched UTC window" })).toContainText(interval);
      await expect(shared.getByRole("button", { name: `Jupiter ${jupiter}`, exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(shared.getByText(`The hypothetical Polymarket position is ${polymarket}.`, { exact: true })).toBeVisible();
      await expect(shared.getByText("2 of your 2 positions pay out")).toBeInViewport({ ratio: 1 });
      await expect(shared.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);
      expect(await shared.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      await shared.getByRole("button", { name: "Copy receipt link" }).click();
      await expect(shared.getByRole("button", { name: "Link copied" })).toBeVisible();
      expect(await shared.evaluate(() => navigator.clipboard.readText())).toBe(new URL(path, url).href);
    }
  } finally {
    await receiver.close();
  }
});

test("focuses the manual comparison URL when clipboard access is blocked and respects later focus", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (target: string) => {
      if (new URL(target).searchParams.get("side") === "UP") {
        await new Promise<void>((_, reject) => {
          window.addEventListener("reject-comparison-copy", () => reject(new Error("Clipboard blocked")), { once: true });
        });
      }
      throw new Error("Clipboard blocked");
    } },
  }));
  await page.goto("/compare?example=reverse&side=DOWN");
  const copy = page.getByRole("button", { name: "Copy comparison link" });
  const fallback = page.getByRole("textbox", { name: "Copy this comparison URL" });
  await copy.focus();
  await page.keyboard.press("Enter");
  const sharedUrl = `${page.url()}#opposing-positions`;
  await expect(fallback).toHaveValue(sharedUrl);
  await expect(fallback).toBeFocused();
  expect(await fallback.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd]))
    .toEqual([0, sharedUrl.length]);

  const up = page.getByRole("button", { name: "Jupiter UP", exact: true });
  await up.focus();
  await page.keyboard.press("Enter");
  await expect(fallback).toHaveCount(0);
  await expect(up).toBeFocused();
  await copy.focus();
  await page.keyboard.press("Enter");
  await up.focus();
  await page.evaluate(() => window.dispatchEvent(new Event("reject-comparison-copy")));
  await expect(fallback).toHaveValue(`${page.url()}#opposing-positions`);
  await expect(up).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("keeps receipt prices legible at 200% browser text size", async ({ browserName, context, page }) => {
  test.skip(browserName !== "chromium", "Uses Chromium's native text-size setting.");
  await page.setViewportSize({ width: 320, height: 800 });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
  await page.goto("/compare?side=DOWN");

  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
  const [scrollWidth, clientWidth] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  await expect(page.getByText("0 of your 2 positions pay out")).toBeVisible();
  await expect(page.getByText("−$13.58", { exact: true })).toBeVisible();
  expect(await page.locator(".proof-prices dt, .proof-prices dd").evaluateAll(cells => cells.every(cell => {
    const bounds = cell.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(cell);
    return Array.from(text.getClientRects()).every(line => line.left >= bounds.left - 1 && line.right <= bounds.right + 1);
  }))).toBe(true);
});

test("opens the saved BTC receipt, compares positions, and rejects another market’s transactions", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/");
  await page.getByRole("link", { name: "Compare BTC settlements" }).click();
  await expect(page.getByRole("heading", { name: "BTC settlement terminal" })).toBeVisible();

  const jupiter = page.getByRole("region", { name: "Jupiter Forecast" });
  const polymarket = page.getByRole("region", { name: "Polymarket" });
  await expect(jupiter.getByText("UP", { exact: true })).toHaveCount(2);
  await expect(polymarket.getByText("DOWN", { exact: true })).toHaveCount(2);
  await expect(jupiter.getByText("$54,313.63", { exact: true })).toBeVisible();
  await expect(jupiter.getByText("$54,329.13", { exact: true })).toBeVisible();
  await expect(polymarket.getByText("$54,325.50", { exact: true })).toBeVisible();
  await expect(polymarket.getByText("$54,311.93", { exact: true })).toBeVisible();
  await expect(page.getByText("Price change", { exact: true })).toHaveCount(2);
  await expect(jupiter.getByText("+$15.49", { exact: true })).toBeVisible();
  const negativeChange = polymarket.getByText("−$13.58", { exact: true });
  await expect(negativeChange).toBeVisible();
  // Each price shows cents and keeps the exact value of the receipt in its title. The cells are read through a plain
  // CSS selector: evaluateAll() on a locator built from a role crashes Firefox on this page (Bugzilla 2090055).
  expect(await page.locator("#jupiter-proof .proof-prices dd").evaluateAll(cells => cells.slice(0, 3).map(cell => cell.getAttribute("title"))))
    .toEqual(["$54,313.63128375207", "$54,329.1258367423825", "+$15.4945529903125"]);
  expect(await page.locator("#polymarket-proof .proof-prices dd").evaluateAll(cells => cells.slice(0, 3).map(cell => cell.getAttribute("title"))))
    .toEqual(["$54,325.502759525960122368", "$54,311.925493825970110464", "−$13.577265699990011904"]);
  expect(await negativeChange.evaluate(cell => {
    const prefix = document.createRange();
    prefix.setStart(cell.firstChild!, 0);
    prefix.setEnd(cell.firstChild!, 3);
    return prefix.getClientRects().length;
  })).toBe(1);
  expect(await page.locator(".proof-prices dd").evaluateAll(cells => cells.every(cell => cell.scrollWidth <= cell.clientWidth))).toBe(true);
  await expect(page.getByTestId("combined-payout")).toContainText("$0 + $0");
  await expect(page.getByText("Saved mainnet receipt", { exact: false })).toBeVisible();
  await expect(page.getByRole("link", { name: "Recheck on-chain evidence" })).toHaveAttribute("href", "/compare?recheck=1");
  await page.getByText("Check opposing positions", { exact: true }).click();
  await expect(page.getByText("0 of your 2 positions pay out")).toBeVisible();
  await page.getByRole("button", { name: "Jupiter UP", exact: true }).click();
  await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();
  await expect(page.getByText("Both pay zero if Jupiter settles DOWN and Polymarket settles UP.")).toBeVisible();
  await expect(jupiter.getByRole("link", { name: "Closing price and outcome transaction" })).toHaveAttribute("href", /\/tx\/2ocDJbT2/);
  await expect(polymarket.getByRole("link", { name: "Payout transaction" })).toHaveAttribute("href", /\/tx\/0x0e6972e1/);
  await expect(page.getByRole("button", { name: /connect wallet/i })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.getByRole("link", { name: "Try a different Jupiter market" }).click();
  await expect(page.getByText("Saved mainnet receipt", { exact: false })).toHaveCount(0);
  await expect(jupiter.getByRole("alert")).toContainText("This transaction belongs to a different Jupiter Forecast market.");
  await expect(polymarket.getByText("DOWN", { exact: true })).toHaveCount(2);
  await expect(page.getByTestId("combined-payout")).toHaveCount(0);

  await page.getByLabel("Polymarket payout hash").fill("0xee5766e51c8d0a83d4511285bff7a9a2abd16e36ba7bbcc978769fbc63245cc1");
  await page.getByRole("button", { name: "Check Polymarket transaction" }).click();
  await expect(polymarket.getByRole("alert")).toContainText("This transaction belongs to a different Polymarket condition.");
  await expect(jupiter.getByText("UP", { exact: true })).toHaveCount(2);
  await expect(page.getByTestId("combined-payout")).toHaveCount(0);

  await page.getByRole("link", { name: "Restore the reference transactions" }).click();
  await expect(page.getByTestId("combined-payout")).toBeVisible();
});

test("imports an exact finalized pair from either venue", async ({ browserName, page }) => {
  await allowClipboard(page.context(), browserName);
  const polygonMarket = "https://polymarket.com/event/btc-updown-15m-1796324400";
  const jupiterMarket = "https://jup.ag/prediction/BISON-3PZusMsKg8mEYurp3itWMYYe4VE3gdo1V3kg4LBLhrw7";
  await page.goto("/compare");
  await page.getByRole("textbox", { name: "Market link" }).fill(polygonMarket);
  await page.getByRole("button", { name: "Find matching market" }).click();
  await expect(page.getByText("Payouts verified", { exact: true })).toBeVisible();
  await expect(page.getByText("Saved mainnet receipt", { exact: false })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("19:00–19:15");
  const sol = page.getByRole("region", { name: "Jupiter Forecast" });
  await expect(sol.getByRole("link", { name: "Open market" })).toHaveAttribute("href", jupiterMarket);
  await expect(sol.getByRole("link", { name: "Closing price and outcome transaction" })).toHaveAttribute("href", /\/tx\/5ZRCcX7b/);
  await page.getByText("Check opposing positions", { exact: true }).click();
  await page.getByRole("button", { name: "Jupiter UP", exact: true }).click();
  await page.getByRole("button", { name: "Copy comparison link" }).click();
  await expect(page.getByRole("button", { name: "Link copied" })).toBeVisible();
  const shared = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(shared.searchParams.get("market")).toBe(jupiterMarket);
  expect(shared.searchParams.get("side")).toBe("UP");
  await page.getByRole("textbox", { name: "Market link" }).fill(jupiterMarket);
  await page.getByRole("button", { name: "Find matching market" }).click();
  await expect(page.getByText("Payouts verified", { exact: true })).toBeVisible();
  const poly = page.getByRole("region", { name: "Polymarket" });
  await expect(poly.getByRole("link", { name: "Open market" })).toHaveAttribute("href", polygonMarket);
  await expect(poly.getByRole("link", { name: "Payout transaction" })).toHaveAttribute("href", /\/tx\/0xddd71319/);
});

test("publishes the transaction journal for all 48 consecutive BTC windows", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/evidence");
  const table = page.getByRole("table", { name: "Verified BTC settlement windows" });
  await expect(table.getByRole("row")).toHaveCount(49);
  await expect(table.getByRole("link", { name: /\btx\b/ })).toHaveCount(192);
  await expect(table.getByRole("rowheader").first()).toContainText("08:15–08:30");
  await expect(table.getByRole("rowheader").last()).toContainText("20:00–20:15");
  const divergent = table.getByRole("row").filter({ hasText: "Outcomes differ" });
  await expect(divergent).toHaveCount(6);
  const original = divergent.filter({ hasText: "16:15–16:30" });
  await expect(original.getByRole("link", { name: "Settlement tx" })).toHaveAttribute("href", /\/tx\/2ocDJbT2/);
  await expect(original.getByRole("link", { name: "Payout tx" })).toHaveAttribute("href", /\/tx\/0x0e6972e1/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await divergent.filter({ hasText: "11:30–11:45" }).getByRole("link", { name: "Recheck" }).click();
  await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
  await expect(page.getByTestId("combined-payout")).toContainText("Your choice, Jupiter UP + Polymarket DOWN, would both pay:");
});

test("keeps the reverse example bound to its own window through a recheck and a rejected proof", async ({ page }) => {
  await page.goto("/compare");
  await page.getByRole("link", { name: "Other $0 + $0 case" }).click();
  const strip = page.getByRole("region", { name: "Matched UTC window" });
  await expect(strip).toContainText("11:30–11:45");
  await expect(page.getByText("Saved mainnet receipt", { exact: false })).toBeVisible();
  await page.getByText("Check opposing positions", { exact: true }).click();
  const jupiter = page.getByRole("region", { name: "Jupiter Forecast", exact: true });
  const polymarket = page.getByRole("region", { name: "Polymarket", exact: true });
  await expect(page.getByRole("button", { name: "Jupiter UP", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("0 of your 2 positions pay out")).toBeVisible();
  await expect(jupiter.getByRole("link", { name: "Closing price and outcome transaction" })).toHaveAttribute("href", /\/tx\/E4Fct6XS/);
  await expect(polymarket.getByRole("link", { name: "Payout transaction" })).toHaveAttribute("href", /\/tx\/0x49a87c51/);

  await page.getByRole("link", { name: "Recheck on-chain evidence" }).click();
  await expect(strip).toContainText("11:30–11:45");
  await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
  await expect(page.getByText("Saved mainnet receipt", { exact: false })).toHaveCount(0);
  await page.getByRole("link", { name: "Open saved receipt" }).click();
  await page.getByLabel("Polymarket payout hash").fill("0x0e6972e14fa2e4858e4bc11bfc1c5a9da8d9ecac6c4884a970d5f671288f9ac5");
  await page.getByRole("button", { name: "Check Polymarket transaction" }).click();
  await expect(strip).toContainText("11:30–11:45");
  await expect(polymarket.getByRole("alert")).toContainText("This transaction belongs to a different Polymarket condition.");
  await expect(page.getByTestId("combined-payout")).toHaveCount(0);
  await page.getByRole("link", { name: "Restore the reference transactions" }).click();
  await expect(page.getByTestId("combined-payout")).toContainText("Jupiter UP + Polymarket DOWN would both pay:");
});
