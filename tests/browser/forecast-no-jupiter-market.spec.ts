import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test as browserTest, type Locator, type Page } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };

// Jupiter Forecast has published nothing for the requested window. The fixture's clock is one minute after that
// window opened, on 2026-12-03, and its listing of the issuer's accounts carries the 11:30–11:45 UTC market of that
// day: the evidence journal lists that window, so its comparison is shown from the journal and finalized records.

const latest = 1796297400;              // 11:30–11:45 UTC on 2026-12-03
const requested = latest + 1_800;       // 12:00–12:15 UTC: this window and the one before it have no market
const polymarket = (opensAt: number) => `https://polymarket.com/event/btc-updown-15m-${opensAt}`;
const sentence = "Jupiter Forecast has published no BTC 15-minute market since the window that opened at " +
  "11:30 UTC on December 3 (checked at 12:01 UTC).";
const old = "Jupiter Forecast has no finalized BTC 15-minute market for this window yet.";
const comparison = "Open the latest comparison, 11:30–11:45 UTC on December 3 ↗";
const comparisonPath = `/compare?market=${encodeURIComponent(polymarket(latest))}`;
expect(windows.some(window => window.opensAt === latest)).toBe(true);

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

async function expectTheFinding(alert: Locator) {
  await expect(alert).toContainText(sentence);
  await expect(alert.getByRole("link", { name: "Retry market import" }))
    .toHaveAttribute("href", `/compare?${new URLSearchParams({ market: polymarket(requested) })}`);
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
});

test("keeps the old sentence when the issuer's listings carry no valid market", async ({ page, pinnedServer }) => {
  const { base, mode, listings } = pinnedServer;
  const alert = await openMissingWindow(page, base, mode, { listed: false });
  await expect(alert).toHaveText(`${old} Retry market import · Open verified example ↗`);
  await expect(alert.getByRole("link", { name: /latest comparison/ })).toHaveCount(0);
  // The open listing, then the walk over eight slices of the compacted accounts, none of which lists anything here.
  expect((await readFile(listings, "utf8")).trim().split("\n")).toEqual(["676", ...Array<string>(8).fill("35")]);
});
