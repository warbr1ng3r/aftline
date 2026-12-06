import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test as browserTest, type Locator, type Page } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };
import december5 from "../../app/evidence/btc-windows-2026-12-05.json" with { type: "json" };
import worldListing from "../fixtures/world-adversarial-listing.json" with { type: "json" };

// Jupiter Forecast has published nothing for the requested window. The fixture's clock is one minute after that
// window opened, on 2026-12-03, and its listing of the issuer's accounts carries the 11:30–11:45 UTC market of that
// day: the evidence journal lists that window, so its comparison is shown from the journal and finalized records.

const latest = 1796297400;              // 11:30–11:45 UTC on 2026-12-03
const requested = latest + 1_800;       // 12:00–12:15 UTC: this window and the one before it have no market
const polymarket = (opensAt: number) => `https://polymarket.com/event/btc-updown-15m-${opensAt}`;
const sentence = "Jupiter Forecast has published no BTC 15-minute market since the window that opened at " +
  "11:30 UTC on December 3 (checked at 12:01 UTC on December 3).";
const old = "Jupiter Forecast has no finalized BTC 15-minute market for this window yet.";
const comparison = "Open the latest comparison, 11:30–11:45 UTC on December 3 ↗";

function pinnedComparison({ jupiter, polymarket }: (typeof windows)[number]) {
  const query = new URLSearchParams({
    market: `https://jup.ag/prediction/BISON-${jupiter.market}`,
    recheck: "1",
    receipt: [jupiter.openingTransaction, jupiter.settlementTransaction,
      polymarket.reportTransaction, polymarket.settlementTransaction].join(","),
  });
  if (jupiter.outcome !== polymarket.outcome) query.set("side", polymarket.outcome);
  return `/compare?${query}`;
}

const comparisonPath = pinnedComparison(windows.find(window => window.opensAt === latest)!);

// Under the alert of a paused series the page says why there is no comparison, how it knows and what happens when the venue
// publishes again. For the recorded pause of the series, 2026-12-05, it also says where the series stopped and links to it and to
// the recorded video.
const recorded = 1_796_452_200;      // 06:30–06:45 UTC on 2026-12-05, the last window of the December 5 journal
const again = " The live comparison is available when both venues list a market for the current window.";
const why = "A comparison needs a market from both venues, Jupiter Forecast and Polymarket, for the same window. Aftline read " +
  "Jupiter Forecast's issuer program on Solana: its latest BTC 15-minute market is the window named above." + again;
const recordedNote = "A comparison needs a market from both venues, Jupiter Forecast and Polymarket, for the same window. Aftline " +
  "read Jupiter Forecast's issuer program on Solana: its latest BTC 15-minute market is the window named above, where a series " +
  "that had run without a gap from July 22, 2026 to December 5, 2026 — 13,049 windows — stopped for the first time. Where the " +
  "series stopped, on the evidence page ↗ · Watch the video: a recorded window from close to verified payouts ↗" + again;
const note = (page: Page) => page.getByTestId("series-pause-note");

const test = browserTest.extend<{ pinnedServer: { base: string; mode: string; listings: string } }>({
  pinnedServer: async ({ request }, use) => {
    const listener = createServer().listen(0, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("No local port available");
    listener.close();
    await once(listener, "close");

    const directory = await mkdtemp(join(tmpdir(), "aftline-no-jupiter-market-"));
    const mode = join(directory, "catalog-mode");
    await writeFile(mode, "jupiter-gap");
    const listings = `${mode}.listing`;
    const base = `http://127.0.0.1:${address.port}`;
    // Keep an earlier successful catalog lookup from hiding the fixture's answers.
    const build = join(directory, ".next");
    await mkdir(build);
    for (const entry of await readdir(".next")) {
      if (entry !== "cache") await symlink(resolve(".next", entry), join(build, entry));
    }
    await symlink(resolve("node_modules"), join(directory, "node_modules"));
    await symlink(resolve("package.json"), join(directory, "package.json"));
    const server = spawn(process.execPath, [
      "--require", "./tests/browser/fixtures/pinned-catalog.cjs",
      "node_modules/next/dist/bin/next", "start", directory, "-H", "127.0.0.1", "-p", String(address.port),
    ], { env: { ...process.env, AFTLINE_TEST_PINNED_CATALOG_MODE_FILE: mode }, stdio: "inherit" });
    const closed = once(server, "close");
    try {
      await expect.poll(async () => (await request.get(`${base}/compare?live=1`, { maxRedirects: 0 })
        .catch(() => undefined))?.status()).toBe(307);
      await use({ base, mode, listings });
    } finally {
      server.kill();
      await closed;
      await rm(directory, { recursive: true, force: true });
    }
  },
});

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated Jupiter index fixture");

async function openMissingWindow(page: Page, base: string, mode: string, { opensAt = requested, listed = true } = {}) {
  await writeFile(mode, listed ? "jupiter-gap" : "jupiter-gap-unlisted");
  await writeFile(`${mode}.listing`, "");
  const link = new URL("/compare", base);
  link.search = new URLSearchParams({ market: polymarket(opensAt) }).toString();
  await page.goto(link.href);
  return page.getByRole("region", { name: "Import a market pair" }).getByRole("alert");
}

// The window after the recorded pause: 07:00–07:15 UTC on 2026-12-05, with the clock at 07:01.
async function openRecordedPause(page: Page, base: string, mode: string) {
  await writeFile(mode, "jupiter-gap-december-5");
  await writeFile(`${mode}.listing`, "");
  const link = new URL("/compare", base);
  link.search = new URLSearchParams({ market: polymarket(recorded + 1_800) }).toString();
  await page.goto(link.href);
  return page.getByRole("region", { name: "Import a market pair" }).getByRole("alert");
}

async function expectTheFinding(alert: Locator) {
  await expect(alert).toContainText(sentence);
  await expect(alert.getByRole("link", { name: "Check for a new market" }))
    .toHaveAttribute("href", "/compare?live=1");
  await expect(alert.getByRole("link", { name: "Open verified example ↗" })).toHaveAttribute("href", "/compare");
  const comparisonLink = alert.getByRole("link", { name: comparison });
  await expect(comparisonLink).toHaveAttribute("href", comparisonPath);
  return comparisonLink;
}

async function expectTheComparison(page: Page) {
  const window = page.getByRole("region", { name: "Matched UTC window" });
  await expect(window).toContainText("11:30–11:45");
  await expect(window).toContainText("Payouts verified", { timeout: 60_000 });
  await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
}

for (const [screen, viewport] of [["1280×900", { width: 1280, height: 900 }], ["390×844", { width: 390, height: 844 }]] as const) {
  for (const script of [true, false]) {
    test(`names the last published market on the first screen at ${screen}${script ? "" : " without JavaScript"} and opens its comparison`,
      async ({ browser, pinnedServer }) => {
        const { base, mode, listings } = pinnedServer;
        const context = await browser.newContext({ javaScriptEnabled: script, viewport });
        try {
          const page = await context.newPage();
          const alert = await openMissingWindow(page, base, mode);
          const comparisonLink = await expectTheFinding(alert);
          await expect(comparisonLink).toBeInViewport({ ratio: 1 });
          // Another pause than the recorded one: the note says only why there is no comparison.
          await expect(note(page)).toHaveText(why);
          await expect(note(page).getByRole("link")).toHaveCount(0);
          expect((await readFile(listings, "utf8")).trim().split("\n")).toEqual(["676"]);
          await comparisonLink.click();
          await expect(page).toHaveURL(new URL(comparisonPath, base).href);
          await expectTheComparison(page);
        } finally {
          await context.close();
        }
      });
  }
}

test("reads nothing for a window that has not opened and keeps the old sentence", async ({ page, pinnedServer }) => {
  const { base, mode, listings } = pinnedServer;
  const alert = await openMissingWindow(page, base, mode, { opensAt: requested + 900 });
  await expect(alert).toHaveText(`${old} Open verified example ↗`);
  expect(await readFile(listings, "utf8")).toBe("");
  await expect(note(page)).toHaveCount(0);
});

test("keeps the old sentence when the issuer's listings carry no valid market", async ({ page, pinnedServer }) => {
  const { base, mode, listings } = pinnedServer;
  const alert = await openMissingWindow(page, base, mode, { listed: false });
  await expect(alert).toHaveText(`${old} Retry market import · Open verified example ↗`);
  await expect(alert.getByRole("link", { name: /latest comparison/ })).toHaveCount(0);
  await expect(note(page)).toHaveCount(0);
  // The open listing, then the walk over eight slices of the compacted accounts, none of which lists anything here.
  expect((await readFile(listings, "utf8")).trim().split("\n")).toEqual(["676", ...Array<string>(8).fill("35")]);
});

for (const state of ["gap", "index-down", "conflict"] as const) {
  test(`checks the verified World listing at the live entry during a Jupiter ${state}`, async ({ request, pinnedServer }) => {
    const { base, mode } = pinnedServer;
    const { market, opensAt, creation } = worldListing;
    await writeFile(mode, state === "gap" ? "jupiter-gap-world" : `jupiter-gap-world-${state}`);
    await writeFile(`${mode}.clock`, String((opensAt + 60) * 1_000));
    const live = await request.get(`${base}/compare?live=1`, { maxRedirects: 0 });
    const importPath = live.headers().location;
    expect(new URL(importPath, base).searchParams.get("market")).toBe(polymarket(opensAt));
    const response = await request.get(new URL(importPath, base).href, { maxRedirects: 0 });
    if (state === "conflict") {
      expect(response.status()).toBe(200);
      expect(await response.text()).toContain("The Polymarket contract could not be matched by exact window");
    } else {
      expect(response.status()).toBe(307);
      const world = new URL(response.headers().location, base);
      expect(world.pathname).toBe("/compare/world");
      expect(world.searchParams.get("world")).toBe(market);
      expect(world.searchParams.get("opening")).toBe(creation.transaction.signatures[0]);
      expect(world.searchParams.get("window")).toBe(String(opensAt));
    }
  });
}

test("advances a delayed live redirect to the new window and keeps a pasted link on the old window", async ({ request, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  const { opensAt, market } = worldListing;
  await writeFile(mode, "jupiter-gap-world");
  await writeFile(`${mode}.clock`, String((opensAt - 1) * 1_000));
  const selected = await request.get(`${base}/compare?live=1`, { maxRedirects: 0 });
  const old = new URL(selected.headers().location, base);
  expect(old.searchParams.get("market")).toBe(polymarket(opensAt - 900));
  await writeFile(`${mode}.clock`, String((opensAt + 1) * 1_000));

  const rolled = await request.get(old.href, { maxRedirects: 0 });
  expect(rolled.status()).toBe(307);
  const current = new URL(rolled.headers().location, base);
  expect(current.searchParams.get("market")).toBe(polymarket(opensAt));
  const matched = await request.get(current.href, { maxRedirects: 0 });
  expect(matched.status()).toBe(307);
  const world = new URL(matched.headers().location, base);
  expect(world.searchParams.get("world")).toBe(market);
  expect(world.searchParams.get("window")).toBe(String(opensAt));

  old.searchParams.delete("live");
  const pasted = await request.get(old.href, { maxRedirects: 0 });
  expect(pasted.status()).toBe(200);
  expect(await pasted.text()).toContain("Jupiter Forecast has no finalized BTC 15-minute market for this window yet.");
});

for (const script of [true, false]) {
  test(`checks the current window after the clock rolls over${script ? "" : " without JavaScript"}`,
    async ({ browser, pinnedServer }) => {
      const { base, mode } = pinnedServer;
      const context = await browser.newContext({ javaScriptEnabled: script });
      try {
        const page = await context.newPage();
        await page.goto(`${base}/compare?live=1`);
        await expect(page).toHaveURL(new URL(`/compare?${new URLSearchParams({ market: polymarket(requested), live: "1" })}`, base).href);
        const check = page.getByRole("link", { name: "Check for a new market" });
        await expect(check).toBeVisible();
        await writeFile(`${mode}.clock`, String((requested + 960) * 1_000));
        await check.click();
        await expect(page).toHaveURL(new URL(`/compare?${new URLSearchParams({ market: polymarket(requested + 900), live: "1" })}`, base).href);
        const alert = page.getByRole("region", { name: "Import a market pair" }).getByRole("alert");
        await expect(alert).toContainText("checked at 12:16 UTC on December 3");
      } finally {
        await context.close();
      }
    });

  test(`for the recorded pause of December 5, says why there is no comparison and where the series stopped${script ? "" : " without JavaScript"}`,
    async ({ browser, pinnedServer }) => {
      const { base, mode, listings } = pinnedServer;
      const context = await browser.newContext({ javaScriptEnabled: script, viewport: { width: 1280, height: 900 } });
      try {
        const page = await context.newPage();
        const alert = await openRecordedPause(page, base, mode);
        await expect(alert).toContainText("Jupiter Forecast has published no BTC 15-minute market since the window that opened at " +
          "06:30 UTC on December 5 (checked at 07:01 UTC on December 5).");
        const comparisonLink = alert.getByRole("link", { name: "Open the latest comparison, 06:30–06:45 UTC on December 5 ↗" });
        const path = pinnedComparison(december5.at(-1)!);
        await expect(comparisonLink).toHaveAttribute("href", path);
        await expect(note(page)).toHaveText(recordedNote);
        const links = note(page).getByRole("link");
        await expect(links).toHaveCount(2);
        await expect(links.nth(0)).toHaveAttribute("href", "/evidence#last-windows-before-the-pause");
        await expect(links.nth(1)).toHaveAttribute("href", "/walkthrough");
        // The note begins below the alert, whose links stay the first thing on the screen.
        const [alertBox, noteBox] = [await alert.boundingBox(), await note(page).boundingBox()];
        expect(noteBox!.y).toBeGreaterThanOrEqual(alertBox!.y + alertBox!.height);
        let openComparison = comparisonLink;
        if (script) {
          await links.nth(0).click();
          await expect(page).toHaveURL(new URL("/evidence#last-windows-before-the-pause", base).href);
          await expect(page.getByRole("heading", { level: 2, name: "Last windows before Jupiter's series paused" }))
            .toBeInViewport({ ratio: 0.99 });
          await expect(page.getByRole("table", { name: "BTC settlement windows before Jupiter's series paused" }).getByRole("row")).toHaveCount(6);
          openComparison = page.getByRole("link", { name: "Open the 06:30–06:45 UTC comparison ↗" });
          await expect(openComparison).toHaveAttribute("href", path);
        }
        await writeFile(listings, "");
        await writeFile(mode, "journal-proof-only");
        await openComparison.click();
        await expect(page).toHaveURL(new URL(path, base).href);
        const window = page.getByRole("region", { name: "Matched UTC window" });
        await expect(window).toContainText("06:30–06:45");
        await expect(window).toContainText("Payouts verified", { timeout: 60_000 });
        expect(await readFile(listings, "utf8")).toBe("");
      } finally {
        await context.close();
      }
    });
}
