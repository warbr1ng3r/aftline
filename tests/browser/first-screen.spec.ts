import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test as browserTest, type Browser, type Page } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };
import capture from "../fixtures/forecast-receipt-concurrency.json" with { type: "json" };

// The first screen of a shared proof link: who settled which way, which positions the amount belongs to, that the
// positions are hypothetical, what "verified" checked, and where the window, the status and the amount sit on a phone.

type FixtureServer = { base: string; setMode(mode: string): Promise<void>; stop(): Promise<void> };

// The deterministic servers of pinned-catalog-recovery.spec.ts and forecast-import-recovery.spec.ts: the production
// build under a fetch wrapper that answers every provider from captured or synthesized records.
async function startServer(fixture: string, variable: string, mode?: string): Promise<FixtureServer> {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No local port available");
  listener.close();
  await once(listener, "close");

  const directory = await mkdtemp(join(tmpdir(), "aftline-first-screen-"));
  const modeFile = join(directory, "mode");
  if (mode !== undefined) await writeFile(modeFile, mode);
  const base = `http://127.0.0.1:${address.port}`;
  // Keep an earlier successful catalog lookup from hiding a later fixture mode.
  const build = join(directory, ".next");
  await mkdir(build);
  for (const entry of await readdir(".next")) {
    if (entry !== "cache") await symlink(resolve(".next", entry), join(build, entry));
  }
  await symlink(resolve("node_modules"), join(directory, "node_modules"));
  await symlink(resolve("package.json"), join(directory, "package.json"));
  const server = spawn(process.execPath, [
    "--require", fixture, "node_modules/next/dist/bin/next", "start", directory, "-H", "127.0.0.1", "-p", String(address.port),
  ], { env: { ...process.env, [variable]: modeFile }, stdio: "inherit" });
  const closed = once(server, "close");
  const stop = async () => {
    server.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  };
  try {
    await expect.poll(async () => {
      const response = await fetch(`${base}/compare?live=1`, { redirect: "manual" }).catch(() => undefined);
      return response?.status;
    }).toBe(307);
  } catch (error) {
    await stop();
    throw error;
  }
  return { base, setMode: next => writeFile(modeFile, next), stop };
}

const test = browserTest.extend<{ pinnedServer: FixtureServer; importServer: FixtureServer }>({
  pinnedServer: async ({}, use) => {
    const server = await startServer("./tests/browser/fixtures/pinned-catalog.cjs",
      "AFTLINE_TEST_PINNED_CATALOG_MODE_FILE", "captured-proof-healthy");
    await use(server);
    await server.stop();
  },
  importServer: async ({}, use) => {
    const server = await startServer("./tests/browser/fixtures/forecast-import-recovery.cjs", "AFTLINE_TEST_MARKET_PUBLISHED_FILE");
    await use(server);
    await server.stop();
  },
});

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires the isolated catalog and proof fixtures");
test.use({ viewport: { width: 1280, height: 900 } });

const pinnedMarket = `https://jup.ag/prediction/BISON-${capture.receipt.jupiter.market}`;
const pinnedReceipt = [...capture.receipt.jupiter.proofs, ...capture.receipt.polymarket.proofs]
  .map(({ url }) => new URL(url).pathname.split("/").at(-1)).join(",");
const importMarket = `https://polymarket.com/event/${capture.receipt.polymarket.slug}`;
const pinnedLink = (query: Record<string, string> = {}) =>
  `/compare?${new URLSearchParams({ market: pinnedMarket, receipt: pinnedReceipt, ...query })}`;
const hypothetical = "Hypothetical positions: nothing is traded and no wallet is connected.";
const check = "Both venue payouts were recalculated from the opening and closing prices in finalized Solana and Polygon records and match each venue’s recorded payout ratio.";
const reference = windows.find(window => window.opensAt === 1796314500)!;
const referenceLink = `/compare?${new URLSearchParams({
  market: `https://jup.ag/prediction/BISON-${reference.jupiter.market}`,
  receipt: [reference.jupiter.openingTransaction, reference.jupiter.settlementTransaction,
    reference.polymarket.reportTransaction, reference.polymarket.settlementTransaction].join(","),
  side: "UP",
})}`;
const phones = [[320, 568], [390, 844]] as const;
const centsPattern = /^[+−]?\$\d{1,3}(,\d{3})*\.\d{2}$/;
const openContext = (browser: Browser, javaScriptEnabled: boolean, viewport: { width: number; height: number }) =>
  browser.newContext({ javaScriptEnabled, viewport });

// An oracle for the page's formatting, built from the decimal string alone and independent of its integer arithmetic:
// whole cents by string comparison of the third digit, then the exact digits with a thousands separator.
function expectedPrice(decimal: string) {
  const [dollars, fraction = ""] = decimal.split(".");
  const hundredths = Number(fraction.padEnd(2, "0").slice(0, 2)) + (fraction[2] !== undefined && fraction[2] >= "5" ? 1 : 0);
  return {
    cents: `$${Number(BigInt(dollars) + BigInt(hundredths === 100 ? 1 : 0)).toLocaleString("en-US")}.${String(hundredths % 100).padStart(2, "0")}`,
    exact: `$${Number(dollars).toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`,
  };
}
const scale = (decimal: string) => {
  const [dollars, fraction = ""] = decimal.split(".");
  return BigInt(dollars) * 10n ** 18n + BigInt(fraction.padEnd(18, "0"));
};
// The difference of two exact strings, as a signed decimal string.
function difference(minuend: string, subtrahend: string) {
  const value = scale(minuend) - scale(subtrahend);
  const magnitude = (value < 0n ? -value : value).toString().padStart(19, "0");
  const fraction = magnitude.slice(-18).replace(/0+$/, "");
  return { sign: value < 0n ? "−" : value > 0n ? "+" : "", decimal: `${magnitude.slice(0, -18)}${fraction ? `.${fraction}` : ""}` };
}

// The bounding boxes of the named items in CSS pixels of the viewport, and whether each lies inside it.
async function firstScreen(page: Page, items: Record<string, string>) {
  await page.evaluate(() => window.scrollTo(0, 0));
  return page.evaluate((selectors: Record<string, string>) => {
    const viewport = { width: innerWidth, height: innerHeight };
    const boxes = Object.fromEntries(Object.entries(selectors).map(([name, selector]) => {
      const { top, bottom, left, right } = document.querySelector(selector)!.getBoundingClientRect();
      return [name, { top: Math.round(top), bottom: Math.round(bottom), left: Math.round(left), right: Math.round(right) }];
    }));
    return {
      viewport,
      boxes,
      fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      inside: Object.values(boxes).every(({ top, bottom, left, right }) =>
        top >= 0 && bottom <= viewport.height && left >= 0 && right <= viewport.width),
    };
  }, items);
}

const firstScreenItems = {
  window: '[data-testid="window-time"]',
  status: '[data-testid="settlement-status"]',
  amount: ".combined-amount",
};

type Stop = { tag: string; id: string; text: string; y: number };

// Tab stops described from plain DOM properties only: an ARIA reflection read in the page world after the role
// engines ran in the isolated world kills Firefox's content process (Bugzilla 2090055).
async function tabStops(page: Page, count: number) {
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.scrollTo(0, 0);
  });
  const stops: Stop[] = [];
  for (let index = 0; index < count; index++) {
    await page.keyboard.press("Tab");
    const stop = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      if (!element) return { tag: "", id: "", text: "", y: 0 };
      return {
        tag: element.tagName.toLowerCase(),
        id: element.id,
        text: (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40),
        y: Math.round(element.getBoundingClientRect().top + scrollY),
      };
    });
    // After the last control of the page the focus moves on to the browser's own interface.
    if (stop.tag === "body" || stop.tag === "") break;
    stops.push(stop);
  }
  return stops;
}

function position(stops: Stop[], label: string, match: (stop: Stop) => boolean) {
  const index = stops.findIndex(match);
  expect(index, `${label} among the tab stops ${stops.map(stop => stop.text || stop.id).join(" | ")}`).toBeGreaterThan(-1);
  return index;
}
const another = " · Compare another market ↘";
const isMarketField = (stop: Stop) => stop.id === "forecast-link";
const isShareControl = (stop: Stop) => /^(Copy|Open) (receipt|proof|market) link|^Open receipt JSON/.test(stop.text);
const isRuleLink = (stop: Stop) => /rules ↗|docs ↗$/.test(stop.text);

for (const javaScriptEnabled of [true, false]) {
  test(`names both settled outcomes and the pair behind $0 + $0 at 1280×900, JavaScript ${javaScriptEnabled ? "on" : "off"}`,
    async ({ browser, pinnedServer }) => {
      const context = await openContext(browser, javaScriptEnabled, { width: 1280, height: 900 });
      try {
        const page = await context.newPage();
        await page.goto(`${pinnedServer.base}/compare?side=UP`);
        const strip = page.getByRole("region", { name: "Matched UTC window" });
        await expect(strip).toContainText("Payouts verified");

        // One sentence names each venue's settled outcome; the amount says which pair of positions it is for.
        const sentence = page.getByTestId("outcome-sentence");
        await expect(sentence).toHaveText("Jupiter Forecast settled UP and Polymarket settled DOWN.");
        await expect(sentence).toBeInViewport({ ratio: 1 });
        const caption = page.getByTestId("payout-caption");
        // The link selects Jupiter UP, so the zero pair is the choice the reader did not make; the pair is named
        // above its amount.
        await expect(caption).toHaveText("The other choice, Jupiter DOWN + Polymarket UP, would both pay:");
        expect((await caption.boundingBox())!.y).toBeLessThan((await page.getByTestId("combined-payout").locator(".combined-amount").boundingBox())!.y);
        // The first screen keeps a way to another market: the link jumps to the import form below the evidence.
        const another = page.getByTestId("link-guide").getByRole("link", { name: "Compare another market" });
        await expect(another).toHaveAttribute("href", "#import-market");
        await expect(another).toBeInViewport({ ratio: 1 });
        await expect(page.locator("#import-market")).toHaveAttribute("aria-label", "Import a market pair");
        await expect(caption).toBeInViewport({ ratio: 1 });
        const payout = page.getByTestId("combined-payout");
        await expect(payout.locator(".combined-amount")).toHaveText("$0 + $0");
        await expect(payout).toBeInViewport({ ratio: 1 });

        // The reader's rows are marked as theirs and no longer contradict the amount.
        const rows = page.getByLabel("Hypothetical position payouts");
        await expect(rows.locator("dt")).toHaveText(["Your Jupiter Forecast UP", "Your Polymarket DOWN"]);
        await expect(rows.locator("dd")).toHaveText(["Would pay out", "Would pay out"]);
        await expect(page.getByText("2 of your 2 positions pay out")).toBeVisible();
        await expect(page.getByText("of 2 positions pay out")).toHaveCount(0);

        // What "verified" checked, and that nothing is traded: in the first screen and outside any disclosure.
        const note = page.getByTestId("hypothetical-note");
        await expect(note).toHaveText(hypothetical);
        await expect(note).toBeInViewport({ ratio: 1 });
        expect(await note.evaluate(element => element.closest("details") === null)).toBe(true);
        await expect(strip).toContainText("Settlement status");
        await expect(page.getByTestId("verified-gloss")).toContainText(check);
        await expect(page.locator(".rule-source")).toBeVisible();

        // One line says what each share link contains, with the same words for the copy buttons and the plain links.
        await expect(page.getByTestId("link-guide")).toHaveText(
          "Receipt link: the verified result of this window only. Comparison link: the same page with your chosen positions. · Compare another market ↘");
        const json = page.getByRole("link", { name: "Open receipt JSON" });
        await expect(json).toHaveAttribute("target", "_blank");
        await expect(json).toHaveAttribute("rel", "noreferrer");
        expect((await firstScreen(page, { amount: ".combined-amount" })).fits).toBe(true);
      } finally {
        await context.close();
      }
    });
}

for (const [width, height] of phones) {
  for (const javaScriptEnabled of [true, false]) {
    test(`keeps the window, the status and the result inside ${width}×${height} on a shared receipt and on an import result, JavaScript ${javaScriptEnabled ? "on" : "off"}`,
      async ({ browser, pinnedServer, importServer }) => {
        const context = await openContext(browser, javaScriptEnabled, { width, height });
        try {
          const page = await context.newPage();
          const items = { ...firstScreenItems, amount: '[data-testid="outcome-sentence"]', gloss: '[data-testid="verified-gloss"]' };
          // Shared proof link of a window whose payouts agree: it has no $0 + $0 pair, so the sentence is the result.
          await page.goto(`${pinnedServer.base}${pinnedLink({ side: "UP" })}`);
          await expect(page.getByTestId("outcome-sentence")).toHaveText("Jupiter Forecast settled UP and Polymarket settled UP.");
          await expect(page.getByTestId("combined-payout")).toHaveCount(0);
          const shared = await firstScreen(page, items);
          expect(shared.inside, JSON.stringify(shared)).toBe(true);
          expect(shared.fits).toBe(true);

          // Import result: the same first screen, with the import form as a secondary control below the result.
          await importServer.setMode("archive-healthy");
          await page.goto(`${importServer.base}/compare`);
          await expect(page.getByRole("button", { name: "Find matching market" })).toHaveClass(/\bsecondary\b/);
          await page.getByRole("textbox", { name: "Market link" }).fill(importMarket);
          await page.getByRole("button", { name: "Find matching market" }).press("Enter");
          await expect(page).toHaveURL(`${importServer.base}/compare?${new URLSearchParams({ market: importMarket })}`);
          await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("Payouts verified");
          await expect(page.getByTestId("outcome-sentence")).toHaveText("Jupiter Forecast settled UP and Polymarket settled UP.");
          const imported = await firstScreen(page, items);
          expect(imported.inside, JSON.stringify(imported)).toBe(true);
          expect(imported.fits).toBe(true);
          const field = await page.getByRole("textbox", { name: "Market link" })
            .evaluate(element => Math.round(element.getBoundingClientRect().top + scrollY));
          expect(imported.boxes.status.bottom).toBeLessThan(field);
        } finally {
          await context.close();
        }
      });
  }
}

test("keeps the window and the status inside the first screen of the live window and claims no settlement", async ({ browser, importServer }) => {
  await importServer.setMode("live-share-healthy");
  const context = await openContext(browser, true, { width: 320, height: 568 });
  try {
    const page = await context.newPage();
    await page.goto(`${importServer.base}/compare?live=1`);
    await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("Live window");
    for (const [width, height] of phones) {
      await page.setViewportSize({ width, height });
      await expect(page.getByTestId("settlement-status")).toHaveText("Live window");
      const live = await firstScreen(page, { window: firstScreenItems.window, status: firstScreenItems.status });
      expect(live.inside, JSON.stringify(live)).toBe(true);
      expect(live.fits).toBe(true);
    }
    await expect(page.getByTestId("outcome-sentence")).toHaveCount(0);
    await expect(page.getByTestId("combined-payout")).toHaveCount(0);
    await expect(page.getByText(/settled (UP|DOWN)/)).toHaveCount(0);
    await expect(page.getByTestId("hypothetical-note")).toHaveText(hypothetical);
  } finally {
    await context.close();
  }
});

// Reads the finalized records of the reference window once, through the run's replaying preload. It is the only
// check here that needs a window with opposing payouts and a market link in the address.
test("keeps the window, the status and the $0 + $0 amount inside the first screen of a shared link with its market", async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(referenceLink);
  await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("Payouts verified", { timeout: 60_000 });
  await expect(page.getByTestId("outcome-sentence")).toHaveText("Jupiter Forecast settled UP and Polymarket settled DOWN.");
  await expect(page.getByTestId("combined-payout").locator(".combined-amount")).toHaveText("$0 + $0");
  for (const [width, height] of phones) {
    await page.setViewportSize({ width, height });
    const screen = await firstScreen(page, { ...firstScreenItems, gloss: '[data-testid="verified-gloss"]' });
    expect(screen.inside, JSON.stringify(screen)).toBe(true);
    expect(screen.fits).toBe(true);
    await expect(page.getByTestId("outcome-sentence")).toBeInViewport({ ratio: 1 });
  }
});

test("focus follows the screen: the result and its evidence before the import form with a result, the form first without", async ({ browser, pinnedServer }) => {
  for (const javaScriptEnabled of [true, false]) {
    const context = await openContext(browser, javaScriptEnabled, { width: 320, height: 568 });
    try {
      const page = await context.newPage();
      await page.goto(`${pinnedServer.base}${pinnedLink({ side: "UP" })}`);
      await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(1);
      const withMarket = await tabStops(page, 32);
      await page.goto(`${pinnedServer.base}/compare`);
      await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(1);
      const saved = await tabStops(page, 32);
      // A link that is no market leaves no result: the form and the reason come first.
      await page.goto(`${pinnedServer.base}/compare?market=${encodeURIComponent("not a market")}`);
      await expect(page.locator('[aria-label="Import a market pair"] [role="alert"]')).toBeVisible();
      const without = await tabStops(page, 24);

      // With a result, on a looked-up market as on the saved example, the share controls of the result strip and the
      // rule links of the evidence come before the import form. Without a result the form follows the header.
      for (const stops of [withMarket, saved]) {
        expect(position(stops, "share control", isShareControl)).toBeLessThan(position(stops, "market field", isMarketField));
        expect(position(stops, "rule link", isRuleLink)).toBeLessThan(position(stops, "market field", isMarketField));
      }
      expect(without.findIndex(isRuleLink)).toBe(-1);
      expect(without.slice(0, 6).every(stop => stop.tag === "a")).toBe(true);
      expect(without[6]).toMatchObject({ id: "forecast-link" });
      // In the single-column layout every following tab stop lies further down the page: focus equals reading order.
      for (const stops of [withMarket, saved, without]) {
        const ascending = stops.slice(1).filter((stop, index) => stop.y < stops[index].y);
        expect(ascending, JSON.stringify(stops)).toEqual([]);
      }
    } finally {
      await context.close();
    }
  }
});

test("opens the receipt JSON in a new tab, like the other ↗ links", async ({ page, pinnedServer }) => {
  await page.goto(`${pinnedServer.base}${pinnedLink()}`);
  const json = page.getByRole("link", { name: "Open receipt JSON" });
  const href = await json.getAttribute("href");
  const [opened] = await Promise.all([page.waitForEvent("popup"), json.press("Enter")]);
  await opened.waitForURL(`${pinnedServer.base}${href}`);
  expect(page.url()).toBe(`${pinnedServer.base}${pinnedLink()}`);
  await opened.close();
});

test("shows cents on the page and keeps the exact value of the receipt JSON in the title", async ({ page, pinnedServer }) => {
  const { jupiter, polymarket } = capture.receipt;
  await page.goto(`${pinnedServer.base}${pinnedLink()}`);
  const href = await page.getByRole("link", { name: "Open receipt JSON" }).getAttribute("href");
  const response = await page.request.get(`${pinnedServer.base}${href}`);
  expect(response.status()).toBe(200);
  expect(await response.text()).toBe(JSON.stringify(capture.receipt));

  for (const [id, venue] of [["#jupiter-proof", jupiter], ["#polymarket-proof", polymarket]] as const) {
    const cells = page.locator(`${id} .proof-prices dd`);
    const shown = (await cells.allTextContents()).slice(0, 3);
    const titles = (await cells.evaluateAll(elements => elements.map(element => element.getAttribute("title")))).slice(0, 3);
    for (const text of shown) expect(text, id).toMatch(centsPattern);
    const change = difference(venue.close, venue.open);
    expect(shown, id).toEqual([venue.open, venue.close].map(decimal => expectedPrice(decimal).cents)
      .concat([`${change.sign}${expectedPrice(change.decimal).cents}`]));
    expect(titles, id).toEqual([venue.open, venue.close].map(decimal => expectedPrice(decimal).exact)
      .concat([`${change.sign}${expectedPrice(change.decimal).exact}`]));
    // A price never breaks inside its number.
    expect(await cells.evaluateAll(elements => elements.slice(0, 3).every(element => {
      const bounds = element.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(element);
      const lines = Array.from(text.getClientRects());
      return lines.length === 1 && lines[0].right <= bounds.right + 1;
    })), id).toBe(true);
  }

  // Half a cent rounds up by integer arithmetic on the page: tests/forecast-price.test.ts checks the rule itself.
});

test("says on every state that the positions are hypothetical, and names a settlement only when both payouts are verified",
  async ({ browser, pinnedServer, importServer }) => {
    const sentence = (page: Page) => page.getByTestId("outcome-sentence");
    const settled = "Jupiter Forecast settled UP and Polymarket settled DOWN.";
    const states = [
      { name: "saved comparison without a market", path: "/compare", outcome: settled,
        gloss: check },
      { name: "import whose catalog is unavailable", path: `/compare?${new URLSearchParams({ market: importMarket })}`, outcome: "", gloss: "" },
      // The captured window closed long ago, so the page no longer polls: it names its manual refresh instead.
      { name: "import whose finalized payout cannot be read", path: `/compare?${new URLSearchParams({ market: pinnedMarket })}`, outcome: "",
        gloss: "At least one payout is not confirmed from final chain records yet. Use “Refresh finalized proofs ↗” to check again." },
    ];
    for (const javaScriptEnabled of [true, false]) {
      const context = await openContext(browser, javaScriptEnabled, { width: 1280, height: 900 });
      try {
        const page = await context.newPage();
        const checkNote = async (name: string) => {
          const note = page.getByTestId("hypothetical-note");
          await expect(note, name).toHaveText(hypothetical);
          await expect(note, name).toBeVisible();
          expect(await note.evaluate(element => element.closest("details") === null), name).toBe(true);
        };
        for (const { name, path, outcome, gloss } of states) {
          await page.goto(`${pinnedServer.base}${path}`);
          // A settlement is named only where both payouts are verified.
          await expect(sentence(page), name).toHaveCount(outcome ? 1 : 0);
          if (outcome) await expect(sentence(page), name).toHaveText(outcome);
          else await expect(page.getByTestId("combined-payout"), name).toHaveCount(0);
          const region = page.getByRole("region", { name: "Matched UTC window" });
          await expect(region, name).toHaveCount(gloss ? 1 : 0);
          if (gloss) {
            await expect(region, name).toContainText(outcome ? "Payouts verified" : "Awaiting proof");
            await expect(region, name).toContainText(gloss);
            if (!outcome) await expect(region.getByRole("button", { name: "Refresh finalized proofs" }), name).toBeVisible();
          }
          await checkNote(name);
        }
        // The live window names no settlement either.
        await importServer.setMode("live-share-healthy");
        await page.goto(`${importServer.base}/compare?live=1`);
        await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("Live window");
        await expect(sentence(page)).toHaveCount(0);
        await checkNote("live window");
        if (javaScriptEnabled) {
          // A pending import keeps the earlier result on screen and says that it is the previous lookup.
          await page.goto(`${pinnedServer.base}${pinnedLink({ side: "UP" })}`);
          let release!: () => void;
          const held = new Promise<void>(resolve => { release = resolve; });
          await page.route(url => url.pathname === "/compare" && url.searchParams.get("market") === importMarket, async route => {
            await held;
            await route.continue();
          });
          try {
            await page.getByRole("textbox", { name: "Market link" }).fill(importMarket);
            await page.getByRole("button", { name: "Find matching market" }).click();
            await expect(page.getByRole("region", { name: "Import a market pair" }).getByRole("status"))
              .toHaveText("Finding the matching market. The comparison above is from the previous lookup.");
            await expect(sentence(page)).toHaveText("Jupiter Forecast settled UP and Polymarket settled UP.");
          } finally {
            release();
          }
          await expect(page.getByRole("region", { name: "Import a market pair" }).getByRole("alert"))
            .toContainText("Jupiter Forecast market lookup is temporarily unavailable.");
          await expect(sentence(page)).toHaveCount(0);
          await checkNote("failed import");
        }
      } finally {
        await context.close();
      }
    }
  });

test("says what the receipt link and the comparison link each contain", async ({ browser }) => {
  const comparison = " Comparison link: the same page with your chosen positions.";
  // The pending state comes first in each server: a finalized read that succeeded once is replayed inside the
  // server's process and would answer the pending state as verified.
  const pending = "captured-proof-partial";
  const cases = [
    { name: "pending proof", mode: pending, path: pinnedLink({ side: "UP" }), side: true,
      own: "Proof link: this window while its payout proof is still pending." },
    { name: "verified receipt", mode: "captured-proof-healthy", path: pinnedLink(), side: false,
      own: "Receipt link: the verified result of this window only." },
    { name: "market without a pinned result", mode: "captured-proof-healthy", path: `/compare?${new URLSearchParams({ market: pinnedMarket })}`,
      side: false, own: "Market link: this market pair only, without a pinned result." },
  ];
  for (const javaScriptEnabled of [true, false]) {
    const server = await startServer("./tests/browser/fixtures/pinned-catalog.cjs", "AFTLINE_TEST_PINNED_CATALOG_MODE_FILE", pending);
    const context = await openContext(browser, javaScriptEnabled, { width: 1280, height: 900 });
    try {
      const page = await context.newPage();
      for (const { name, mode, path, side, own } of cases) {
        await server.setMode(mode);
        await page.goto(`${server.base}${path}`);
        const guide = page.getByTestId("link-guide");
        // A comparison link stands next to the copy control once a side is chosen, or as soon as the page runs
        // JavaScript; without either, the guide names only the control that is on screen.
        await expect(guide, name).toHaveText(javaScriptEnabled || side ? `${own}${comparison}${another}` : `${own}${another}`);
        await expect(guide, name).toBeVisible();
      }
    } finally {
      await context.close();
      await server.stop();
    }
  }
});
