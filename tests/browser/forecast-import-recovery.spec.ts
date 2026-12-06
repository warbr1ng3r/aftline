import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test as browserTest, type Page, type Request } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };
import archive from "../fixtures/forecast-receipt-concurrency.json" with { type: "json" };

const market = "https://polymarket.com/event/btc-updown-15m-1796325300";
const jupiter = "https://jup.ag/prediction/BISON-4cSdaNzQtg8Dmf1BHypZr75TN33QhyEgPUzTJMqcQQ2w";
const liveJupiter = "https://jup.ag/prediction/BISON-11111111111111111111111111111112";

const test = browserTest.extend<{ importServer: { base: string; published: string } }>({
  importServer: async ({ request }, use) => {
    const listener = createServer().listen(0, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("No local port available");
    listener.close();
    await once(listener, "close");

    const directory = await mkdtemp(join(tmpdir(), "aftline-import-recovery-"));
    const published = join(directory, "published");
    const base = `http://127.0.0.1:${address.port}`;
    // Reuse the production build while keeping this test's cached market data isolated.
    const build = join(directory, ".next");
    await mkdir(build);
    for (const entry of await readdir(".next")) {
      if (entry !== "cache") await symlink(resolve(".next", entry), join(build, entry));
    }
    await symlink(resolve("node_modules"), join(directory, "node_modules"));
    await symlink(resolve("package.json"), join(directory, "package.json"));
    const server = spawn(process.execPath, [
      "--require", "./tests/browser/fixtures/forecast-import-recovery.cjs",
      "node_modules/next/dist/bin/next", "start", directory, "-H", "127.0.0.1", "-p", String(address.port),
    ], { env: { ...process.env, AFTLINE_TEST_MARKET_PUBLISHED_FILE: published }, stdio: "inherit" });
    const closed = once(server, "close");
    try {
      await expect.poll(async () => (await request.get(`${base}/compare?live=1`, { maxRedirects: 0 })
        .catch(() => undefined))?.status()).toBe(307);
      await use({ base, published });
    } finally {
      server.kill();
      await closed;
      await rm(directory, { recursive: true, force: true });
    }
  },
});

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated market catalog fixture");

function setVisibility(page: Page, state: DocumentVisibilityState) {
  return page.evaluate(value => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

function isImportRefresh(request: Request, link: string) {
  const headers = request.headers();
  return headers.rsc === "1" && !headers["next-router-prefetch"] &&
    new URL(request.url()).searchParams.get("market") === link;
}

// The slow-index fixture holds the primary index for 2 500 ms while a hedged lookup shows the pair in
// about 0.45 s, so half the delay keeps a 2x margin on both sides.
const pairArrival = 1_250;

// The matched strip shows the link's window as "YYYY-MM-DD · HH:MM–HH:MM".
function windowOf(link: string) {
  const opensAt = Number(link.slice(link.lastIndexOf("-") + 1));
  const [date, start] = new Date(opensAt * 1_000).toISOString().split("T");
  const end = new Date((opensAt + 900) * 1_000).toISOString().slice(11, 16);
  return `${date} · ${start.slice(0, 5)}–${end}`;
}

test("shares a confirmed live Polymarket import after its catalog goes offline", async ({ browser, importServer }) => {
  const { base, published } = importServer;
  const sender = await browser.newContext({ javaScriptEnabled: false });
  const recipient = await browser.newContext({ javaScriptEnabled: false });
  try {
    await writeFile(published, "live-share-healthy");
    const source = await sender.newPage();
    await source.goto(`${base}/compare?live=1`);
    const url = new URL(source.url());
    const market = url.searchParams.get("market")!;
    url.searchParams.set("market", `${market}?ref=sender`);
    url.searchParams.set("side", "UP");
    await source.goto(url.href);
    await expect(source.getByText("Both windows confirmed on-chain.", { exact: false })).toBeVisible();
    const nativeMarket = await source.getByRole("link", { name: "Open market link" }).getAttribute("href");
    const nativePositions = await source.getByRole("link", { name: "Open comparison link" }).getAttribute("href");
    const alternateSource = await source.getByRole("region", { name: "Jupiter Forecast" })
      .getByRole("link", { name: "Open market" }).getAttribute("href");

    await writeFile(published, "live-share-outage");
    const received = await recipient.newPage();
    await received.goto(`${base}${nativePositions}`);
    await expect(received.getByText("Both windows confirmed on-chain.", { exact: false })).toBeVisible({ timeout: 1_800 });
    await expect(received.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");
    await expect(received.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
    expect(new URL(nativeMarket!, base).searchParams.get("market")).toBe(market);
    expect(new URL(received.url()).searchParams.get("market")).toBe(market);

    await received.goto(`${base}/compare?${new URLSearchParams({ market: alternateSource! })}`);
    await expect(received.getByRole("alert")).toContainText("The Polymarket catalog is temporarily unavailable.");
  } finally {
    await recipient.close();
    await sender.close();
  }
});

test("imports the live pair without waiting for a slow Jupiter index", async ({ browser, request, importServer }) => {
  const { base, published } = importServer;
  await writeFile(published, "live-share-slow-index");
  const redirect = await request.get(`${base}/compare?live=1`, { maxRedirects: 0 });
  const market = new URL(redirect.headers().location, base).searchParams.get("market")!;
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const match = page.getByRole("region", { name: "Matched UTC window" });
    // Nothing is sent before the lookup ends, so the bound has to cover the navigation itself.
    const navigation = page.goto(`${base}/compare?${new URLSearchParams({ market })}`);
    try {
      await expect(match).toBeVisible({ timeout: pairArrival });
    } finally {
      // A late navigation finishes before the context closes, so only the bound can fail here.
      await navigation;
    }
    await expect(match).toContainText(windowOf(market));
    await expect(page.getByRole("region", { name: "Jupiter Forecast" })
      .getByRole("link", { name: "Open market" })).toHaveAttribute("href", liveJupiter);
    await expect(page.getByRole("alert")).toHaveCount(0);
    const share = await page.getByRole("link", { name: "Open market link" }).getAttribute("href");
    expect(new URL(share!, base).searchParams.get("market")).toBe(market);
  } finally {
    await context.close();
  }
});

test("imports the live pair over the saved one without waiting for a slow Jupiter index", async ({ page, request, importServer }) => {
  const { base, published } = importServer;
  await writeFile(published, "live-share-slow-index");
  const redirect = await request.get(`${base}/compare?live=1`, { maxRedirects: 0 });
  const market = new URL(redirect.headers().location, base).searchParams.get("market")!;
  await page.goto(`${base}/compare`);
  const match = page.getByRole("region", { name: "Matched UTC window" });
  await expect(match).toContainText("16:15–16:30");
  const importer = page.getByRole("region", { name: "Import a market pair" });
  const submit = importer.getByRole("button", { name: "Find matching market" });
  await importer.getByLabel("Market link").fill(market);
  await submit.press("Enter");
  await expect(importer.getByRole("status")).toContainText("Finding the matching market.");
  await expect(match).toContainText(windowOf(market), { timeout: pairArrival });
  await expect(page).toHaveURL(`${base}/compare?${new URLSearchParams({ market })}`);
  await expect(page.getByRole("region", { name: "Jupiter Forecast" })
    .getByRole("link", { name: "Open market" })).toHaveAttribute("href", liveJupiter);
});

test("shares a cold live import across requests and retries after a rate limit", async ({ request, importServer }) => {
  const { base, published } = importServer;
  const limited = "live-share-overlap-rate-limited";
  const recovered = "live-share-overlap-recovered";
  await writeFile(published, limited);
  const redirect = await request.get(`${base}/compare?live=1`, { maxRedirects: 0 });
  const url = new URL(redirect.headers().location, base);
  const getOverlappingPages = () => Promise.all(Array.from({ length: 6 }, async () => {
    const response = await request.get(url.href);
    expect(response.ok()).toBe(true);
    return response.text();
  }));

  for (const html of await getOverlappingPages()) {
    expect(html).toContain("Try again in 37 seconds.");
    expect(html).not.toContain("Matched UTC window");
  }
  await writeFile(published, recovered);
  for (const html of await getOverlappingPages()) {
    expect(html).toContain("Both windows confirmed on-chain.");
    expect(html).not.toContain("Open receipt JSON");
  }
  const reads = (await readFile(`${published}.overlap-reads`, "utf8")).trim().split("\n");
  expect(reads.sort()).toEqual([limited, recovered].flatMap(mode =>
    ["Gamma", "getAccountInfo", "getProgramAccounts"].map(method => `${mode} ${method}`)).sort());
});

test("announces a delayed comparison import and ignores a repeated submit", async ({ page, request, importServer }) => {
  const { base, published } = importServer;
  await writeFile(published, "live-share-overlap-rate-limited");
  const current = await request.get(`${base}/compare?live=1`, { maxRedirects: 0 });
  const live = new URL(current.headers().location, base);
  const market = `${live.searchParams.get("market")}?ref=compare`;
  const target = `${base}/compare?${new URLSearchParams({ market })}`;
  const finish = Promise.withResolvers<void>();
  const requests: Request[] = [];
  await page.route(url => url.pathname === "/compare" && url.searchParams.get("market") === market, async route => {
    requests.push(route.request());
    await finish.promise;
    await route.continue();
  });

  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(`${base}/compare`);
  const pair = page.getByRole("region", { name: "Matched UTC window" });
  await expect(pair.getByRole("button", { name: "Copy receipt link" })).toBeVisible();
  const importer = page.getByRole("region", { name: "Import a market pair" });
  const submit = importer.getByRole("button", { name: "Find matching market" });
  await importer.getByLabel("Market link").fill(market);
  try {
    await submit.press("Enter");
    await expect.poll(() => requests.length).toBe(1);
    // The saved example is a result too: the comparison sits above the import form.
    await expect(importer.getByRole("status")).toContainText("The comparison above is from the previous lookup.");
    await expect(submit).toBeDisabled();
    await expect(pair.getByRole("status")).toHaveText("Payouts verified");
    await submit.press("Enter");
  } finally {
    finish.resolve();
  }

  await expect(page).toHaveURL(target);
  await expect(importer.getByRole("alert")).toContainText("Try again in 37 seconds.");
  await expect(submit).toBeEnabled();
  await expect(pair).toHaveCount(0);
  expect(requests).toHaveLength(1);

  await writeFile(published, "live-share-overlap-recovered");
  await page.evaluate(() => { window.location.hash = "opposing-positions"; });
  await submit.press("Enter");
  await expect(pair.getByRole("status")).toHaveText("Live window");
  await expect(page).toHaveURL(target);
  await expect(page.getByText("Both windows confirmed on-chain.", { exact: false })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
  await expect(submit).toBeEnabled();
  expect(requests).toHaveLength(2);
  expect(requests[1].headers().rsc).toBe("1");
});

test("shares a pending live rule read and verifies it again after success or rate limiting", async ({ request, importServer }) => {
  const { base, published } = importServer;
  const healthy = "live-share-rule-overlap-healthy";
  const limited = "live-share-rule-overlap-rate-limited";
  await writeFile(published, healthy);
  const live = await request.get(`${base}/compare?live=1`, { maxRedirects: 0 });
  expect(live.status()).toBe(307);
  const url = new URL(live.headers().location, base);
  const getPages = (count: number) => Promise.all(Array.from({ length: count }, async () => {
    const response = await request.get(url.href);
    expect(response.ok()).toBe(true);
    const html = await response.text();
    expect(html).not.toContain("Open receipt JSON");
    return html;
  }));

  for (const html of await getPages(6)) expect(html).toContain("Both windows confirmed on-chain.");
  expect((await getPages(1))[0]).toContain("Both windows confirmed on-chain.");
  await writeFile(published, limited);
  for (const html of await getPages(6)) {
    expect(html).toContain("Try again in 37 seconds.");
    expect(html).not.toContain("Both windows confirmed on-chain.");
  }
  await writeFile(published, healthy);
  expect((await getPages(1))[0]).toContain("Both windows confirmed on-chain.");
  const reads = (await readFile(`${published}.rule-overlap-reads`, "utf8")).trim().split("\n");
  expect(reads).toEqual([
    `${healthy} polygon.drpc.org`, `${healthy} polygon.drpc.org`,
    `${limited} polygon.drpc.org`, `${limited} polygon-bor-rpc.publicnode.com`,
    `${healthy} polygon.drpc.org`,
  ]);
});

test("keeps the explicit position when recovering a damaged receipt link", async ({ browser, importServer }) => {
  const { base, published } = importServer;
  const receipt = new URL(archive.path, base).searchParams;
  const archivedMarket = receipt.get("market")!;
  const pins = receipt.get("receipt")!;
  const valid = new URL(`/compare?${receipt}&side=UP`, base);
  const restored = `/compare?${new URLSearchParams({ market: archivedMarket, side: "UP" })}`;
  const reads = () => readFile(`${published}.archive-reads`, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  await writeFile(published, "archive-healthy");

  for (const javaScriptEnabled of [false, true]) {
    const context = await browser.newContext({ javaScriptEnabled });
    try {
      const page = await context.newPage();
      const malformed = new URL(valid);
      if (javaScriptEnabled) {
        await page.goto(valid.href);
        await expect(page.getByRole("button", { name: "Copy comparison link" })).toBeVisible();
        malformed.searchParams.append("receipt", pins);
      } else {
        malformed.searchParams.set("receipt", pins.split(",").slice(0, 3).join(","));
      }
      const before = await reads();
      await page.goto(malformed.href);
      const alert = page.getByRole("region", { name: "Import a market pair" }).getByRole("alert");
      await expect(alert).toContainText("Shared receipt rejected");
      await expect(page.getByRole("region", { name: "Matched UTC window" })).toHaveCount(0);
      expect(await reads()).toBe(before);
      const recovery = alert.getByRole("link", { name: "Open this market" });
      await expect(recovery).toHaveAttribute("href", restored);
      await recovery.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(new URL(restored, base).href);
      await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
      await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");

      for (const sides of [[], ["UP", "UP"], ["UP", "DOWN"], ["invalid"]]) {
        const ambiguous = new URL(malformed);
        ambiguous.searchParams.delete("side");
        sides.forEach(side => ambiguous.searchParams.append("side", side));
        await page.goto(ambiguous.href);
        await expect(alert).toContainText("Shared receipt rejected");
        await expect(recovery).toHaveCount(0);
      }
      const invalidMarket = new URL(malformed);
      invalidMarket.searchParams.set("market", "https://example.com/");
      await page.goto(invalidMarket.href);
      await expect(recovery).toHaveCount(0);

      if (javaScriptEnabled) {
        await page.goto(malformed.href);
        await page.getByRole("textbox", { name: "Market link" }).fill(market);
        await writeFile(published, "rule-healthy");
        await page.getByRole("button", { name: "Find matching market" }).click();
        await expect(page).toHaveURL(`${base}/compare?${new URLSearchParams({ market })}`);
        await expect(page.getByRole("button", { name: "Jupiter DOWN" })).toHaveAttribute("aria-pressed", "true");
      }
    } finally {
      await context.close();
    }
  }
});

test("reuses an archived match without reusing its payout proofs during discovery loss", async ({ browser, importServer }) => {
  const { base, published } = importServer;
  const { jupiter, polymarket } = archive.receipt;
  const link = `https://polymarket.com/event/${polymarket.slug}`;
  const query = new URLSearchParams({ market: link, side: "UP" });
  const path = `/compare?${query}`;
  const positionPath = `${path}#opposing-positions`;
  const retryPath = `/compare/refresh?${query}`;
  const sender = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 568 } });
  try {
    await writeFile(published, "archive-cold");
    const page = await sender.newPage();
    await page.goto(`${base}${positionPath}`);
    await expect(page.getByRole("alert")).toContainText("temporarily unavailable");
    await expect(page.getByRole("region", { name: "Matched UTC window" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
    const retry = page.getByRole("link", { name: "Retry market import" });
    await expect(retry).toHaveAttribute("href", retryPath, { timeout: 1_500 });
    await writeFile(published, "archive-healthy");
    await retry.focus();
    const redirect = page.waitForResponse(response => response.url() === `${base}${retryPath}`);
    await page.keyboard.press("Enter");
    expect((await redirect).status()).toBe(303);
    await expect(page).toHaveURL(`${base}${positionPath}`);
    const positions = page.locator("#opposing-positions");
    await expect(positions).toBeInViewport();
    await expect(positions).toBeFocused();
    await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
  } finally {
    await sender.close();
  }

  const recipient = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });
  try {
    await writeFile(published, "archive-warm");
    const page = await recipient.newPage();
    await page.goto(`${base}${path}`);
    await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("06:30–06:45");
    await expect(page.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveAttribute("href", archive.path);
    await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("1 of your 2 positions pay out")).toBeVisible();
    for (const [name, evidence] of [["Jupiter Forecast", jupiter], ["Polymarket", polymarket]] as const) {
      const venue = page.getByRole("region", { name, exact: true });
      const amounts = venue.locator(".proof-prices dd");
      for (const [index, exact] of [evidence.open, evidence.close].entries()) {
        // The page shows whole cents, rounded half a cent up from the string, and keeps the exact value in its title.
        const [dollars, fraction = ""] = exact.split(".");
        const cents = BigInt(dollars) * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2)) +
          (fraction[2] !== undefined && fraction[2] >= "5" ? 1n : 0n);
        expect((await amounts.nth(index).textContent())!.replaceAll(",", "")).toBe(`$${cents / 100n}.${cents % 100n}`);
        expect((await amounts.nth(index).getAttribute("title"))!.replaceAll(",", "")).toBe(`$${exact}`);
      }
      for (const proof of evidence.proofs) {
        await expect(venue.getByRole("link", { name: proof.label })).toHaveAttribute("href", proof.url);
      }
    }
    const reads = (await readFile(`${published}.archive-reads`, "utf8")).trim().split("\n");
    expect(reads).toContain("archive-cold Gamma");
    expect(reads).toContain("archive-cold getProgramAccounts");
    const pins = [...jupiter.proofs, ...polymarket.proofs].map(proof => new URL(proof.url).pathname.split("/").at(-1));
    expect(reads.filter(read => read.startsWith("archive-warm ")).sort()).toEqual(pins.map(pin => `archive-warm ${pin}`).sort());
  } finally {
    await recipient.close();
  }
});

test("imports the recorded Gamma market ID and retries the same native URL", async ({ browser, importServer }) => {
  const { base, published } = importServer;
  const market = "https://gamma-api.polymarket.com/markets/7554256";
  const canonicalMarket = `https://polymarket.com/event/${archive.receipt.polymarket.slug}`;
  const path = `/compare?${new URLSearchParams({ market })}`;
  const canonicalPath = `/compare?${new URLSearchParams({ market: canonicalMarket })}`;
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 568 } });
  try {
    const page = await context.newPage();
    const match = page.getByRole("region", { name: "Matched UTC window" });
    const alert = page.getByRole("region", { name: "Import a market pair" }).getByRole("alert");
    const retry = alert.getByRole("link", { name: "Retry market import" });
    await writeFile(published, "archive-id-throttled");
    await page.goto(`${base}/compare`);
    await page.getByLabel("Market link").fill(market);
    await page.getByRole("button", { name: "Find matching market" }).press("Enter");
    await expect(alert).toContainText("Try again in 37 seconds.");
    await expect(match).toHaveCount(0);
    await expect(retry).toHaveAttribute("href", path);
    expect(await readFile(`${published}.archive-reads`, "utf8")).toBe("archive-id-throttled Gamma ID\n");

    await writeFile(published, "archive-healthy");
    await retry.press("Enter");
    await expect(page).toHaveURL(`${base}${canonicalPath}`);
    await expect(match).toContainText("06:30–06:45");
    await expect(match).toContainText("Payouts verified");
    await expect(match.getByRole("link", { name: "Open receipt JSON" })).toHaveAttribute("href", archive.path);
    const gammaIdReads = async () => (await readFile(`${published}.archive-reads`, "utf8")).split("\n")
      .filter(read => read.endsWith("Gamma ID"));
    const beforeReload = await gammaIdReads();
    await writeFile(published, "archive-id-throttled");
    await page.reload();
    await expect(match).toContainText("Payouts verified");
    expect(await gammaIdReads()).toEqual(beforeReload);
    await page.getByText("Check opposing positions", { exact: true }).press("Enter");
    const position = page.getByRole("button", { name: "Jupiter UP", exact: true });
    await expect(position).toBeVisible();
    await position.press("Enter");
    await expect(page.getByRole("link", { name: "Open comparison link" })).toHaveAttribute(
      "href", `${archive.path.replace("/api/forecast/receipt", "/compare")}&side=UP#opposing-positions`);

    const receipt = new URL(archive.path, base).searchParams.get("receipt")!;
    const [, jupiter, , polymarket] = receipt.split(",");
    const proofQuery = new URLSearchParams({ market, recheck: "1", jupiter, polymarket, receipt, side: "DOWN" });
    await writeFile(published, "archive-healthy");
    await page.goto(`${base}/compare?${proofQuery}#polymarket-proof`);
    proofQuery.set("market", canonicalMarket);
    await expect(page).toHaveURL(`${base}/compare?${proofQuery}#polymarket-proof`);
    await expect(match).toContainText("Payouts verified");

    for (const [mode, message] of [
      ["archive-id-wrong-echo", "This Polymarket ID does not match the catalog listing."],
      ["archive-id-other-series", "This Polymarket link is outside the BTC 15-minute series."],
      ["archive-id-wrong-condition", "This Polymarket ID does not match the condition listed for this BTC window."],
    ] as const) {
      await writeFile(published, mode);
      await page.goto(`${base}${path}`);
      await expect(alert).toContainText(message);
      await expect(match).toHaveCount(0);
      await expect(retry).toHaveCount(0);
    }
    const before = await readFile(`${published}.archive-reads`, "utf8");
    for (const invalid of [market.replace("7554256", "not-a-number"), market.replace("polymarket.com", "polymarket.com.example")]) {
      await page.goto(`${base}/compare?${new URLSearchParams({ market: invalid })}`);
      await expect(alert).toBeVisible();
      await expect(match).toHaveCount(0);
    }
    expect(await readFile(`${published}.archive-reads`, "utf8")).toBe(before);
  } finally {
    await context.close();
  }
});

test("chooses a position without JavaScript and keeps the original receipt pins", async ({ browser, importServer }) => {
  const { base, published } = importServer;
  const exact = new URL(archive.path, base).searchParams;
  const query = new URLSearchParams({ market: exact.get("market")!, recheck: "1", receipt: exact.get("receipt")!, side: "DOWN" });
  const path = `/compare?${query}`;
  const reader = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });
  try {
    await writeFile(published, "archive-healthy");
    const page = await reader.newPage();
    await page.goto(`${base}${path}`);
    const choice = page.getByRole("button", { name: "Jupiter UP", exact: true });
    await expect(page.getByRole("button", { name: "Jupiter DOWN", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(choice).toBeEnabled({ timeout: 1_500 });
    await choice.focus();
    query.set("side", "UP");
    const target = `${base}/compare?${query}#opposing-positions`;
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(target);
    await expect(page.locator("#opposing-positions")).toBeInViewport();
    await expect(choice).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByLabel("Hypothetical position payouts").locator("dt").nth(0)).toHaveText("Your Jupiter Forecast UP");
    await expect(page.getByLabel("Hypothetical position payouts").locator("dt").nth(1)).toHaveText("Your Polymarket DOWN");
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveAttribute("href", archive.path);
  } finally {
    await reader.close();
  }
});

test("retries the same market, pins and side from a native link without JavaScript", async ({ browser, importServer }) => {
  const { base, published } = importServer;
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });
  try {
    const page = await context.newPage();
    const journalEntry = windows.find(entry => entry.opensAt === 1796325300)!;
    const receipt = [journalEntry.jupiter.openingTransaction, journalEntry.jupiter.settlementTransaction,
      journalEntry.polymarket.reportTransaction, journalEntry.polymarket.settlementTransaction].join(",");
    const query = new URLSearchParams({ market: jupiter, receipt, side: "DOWN" });
    const retryPath = `/compare/refresh?${query}`;
    const positionPath = `/compare?${query}#opposing-positions`;
    await page.goto(`${base}${positionPath}`);

    await expect(page.getByText("Polymarket has no BTC 15-minute market for this exact window yet.")).toBeVisible();
    const retry = page.getByRole("link", { name: "Retry market import" });
    await expect(retry).toHaveAttribute("href", retryPath, { timeout: 3_000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await writeFile(published, "");
    await retry.focus();
    const navigation = page.waitForRequest(request => request.isNavigationRequest() && request.url() === `${base}${retryPath}`);
    await page.keyboard.press("Enter");
    expect((await navigation).method()).toBe("GET");
    await expect(page).toHaveURL(`${base}${positionPath}`);
    await expect(page.locator("#opposing-positions")).toBeInViewport();
    await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("19:15–19:30");
    await expect(page.getByRole("button", { name: "Jupiter DOWN" })).toHaveAttribute("aria-pressed", "true");

    const offBoundary = "https://polymarket.com/event/btc-updown-15m-1796325301";
    await page.goto(`${base}/compare?${new URLSearchParams({ market: offBoundary, side: "DOWN" })}`);
    await expect(page.getByText("The Polymarket link does not start on a UTC quarter hour.")).toBeVisible();
    await expect(retry).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("imports the same live pair once the catalog publishes while its tab is hidden", async ({ page, importServer }) => {
  const { base, published } = importServer;
  await page.clock.install({ time: new Date("2026-12-03T19:16:00Z") });
  const resume = Promise.withResolvers<void>();
  let retries = 0;

  await page.route(/\/compare\?/, async route => {
    if (isImportRefresh(route.request(), market)) {
      retries++;
      await resume.promise;
    }
    await route.continue();
  });

  try {
    await page.goto(`${base}/compare?live=1`);
    const initialUrl = page.url();
    expect(new URL(initialUrl).searchParams.get("market")).toBe(market);
    await expect(page.getByText("Polymarket has no BTC 15-minute market for this exact window yet.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Retry market import" })).toBeVisible();
    await setVisibility(page, "hidden");
    await page.clock.fastForward(310_000);
    expect(retries).toBe(0);

    await writeFile(published, "");
    await setVisibility(page, "visible");
    await expect.poll(() => retries, { timeout: 2_000 }).toBe(1);
    await setVisibility(page, "hidden");
    await setVisibility(page, "visible");
    await page.clock.fastForward(24_000);
    expect(retries).toBe(1);
    resume.resolve();

    const match = page.getByRole("region", { name: "Matched UTC window" });
    await expect(match).toContainText("19:15–19:30");
    await expect(match).toContainText("Live window");
    await expect(page.getByRole("region", { name: "Jupiter Forecast" }).getByRole("link", { name: /Open market/ })).toHaveAttribute("href", jupiter);
    await expect(page.getByRole("region", { name: "Polymarket" }).getByRole("link", { name: /Open market/ })).toHaveAttribute("href", market);
    await expect(page).toHaveURL(`${base}/compare?${new URLSearchParams({ market })}`);
  } finally {
    resume.resolve();
  }
});

test("keeps retrying a pending import when the device clock jumps forward", async ({ page, importServer }) => {
  const { base, published } = importServer;
  await page.clock.install({ time: new Date("2026-12-03T19:16:00Z") });
  await page.goto(`${base}/compare?live=1`);
  await expect(page.getByRole("link", { name: "Retry market import" })).toBeVisible();
  await page.clock.runFor(1_000);

  await writeFile(published, "");
  await page.clock.setSystemTime(new Date("2026-12-03T21:16:00Z"));
  const refreshed = page.waitForRequest(request => isImportRefresh(request, market), { timeout: 4_000 });
  await page.clock.runFor(12_000);
  await refreshed;

  const match = page.getByRole("region", { name: "Matched UTC window" });
  await expect(match).toContainText("19:15–19:30");
  await expect(match).toContainText("Live window");
  expect(new URL(page.url()).searchParams.get("market")).toBe(market);
});

test("honors Gamma's retry hint for automatic imports and keeps the manual link usable", async ({ page, importServer }) => {
  const { base, published } = importServer;
  const isRetry = (request: Request) => isImportRefresh(request, market);
  const start = Date.parse("2026-12-03T19:16:00Z");
  let retries = 0;
  page.on("request", request => { if (isRetry(request)) retries++; });
  await writeFile(published, "30");
  await page.clock.install({ time: new Date(start) });
  await page.clock.pauseAt(new Date(start + 200));
  await page.goto(`${base}/compare?${new URLSearchParams({ market, side: "UP" })}`);

  const form = page.getByRole("region", { name: "Import a market pair" });
  const retry = form.getByRole("link", { name: "Retry market import" });
  await expect(form.getByRole("alert")).toContainText("The Polymarket catalog is temporarily unavailable.");
  await expect(retry).toBeVisible();
  await page.clock.runFor(1_000);

  await page.clock.runFor(12_000);
  await setVisibility(page, "hidden");
  await setVisibility(page, "visible");
  await page.clock.runFor(12_000);
  expect(retries).toBe(0);

  await Promise.all([
    page.waitForResponse(response => isRetry(response.request())),
    page.clock.runFor(7_000),
  ]);
  await expect(retry).toBeEnabled();
  expect(retries).toBe(1);

  await page.clock.runFor(12_000);
  await setVisibility(page, "hidden");
  await setVisibility(page, "visible");
  expect(retries).toBe(1);

  await writeFile(published, "");
  await Promise.all([page.waitForRequest(isRetry), retry.click()]);
  await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("Live window");
  expect(retries).toBe(2);
  expect(new URL(page.url()).searchParams.get("side")).toBe("UP");
});

for (const [failure, delay] of [["rule-throttled", 24], ["rule-unreachable", 60]] as const) {
  test(`rechecks the live Polymarket rule after ${failure} and before either venue settles`, async ({ page, importServer }) => {
    const { base, published } = importServer;
    const url = `${base}/compare?${new URLSearchParams({ market, side: "UP" })}`;
    const start = Date.parse("2026-12-03T19:16:00Z");
    await writeFile(published, failure);
    await page.clock.install({ time: new Date(start) });
    await page.clock.pauseAt(new Date(start + 200));
    let rechecks = 0;
    page.on("request", request => { if (isImportRefresh(request, market)) rechecks++; });
    await page.goto(url);

    const matched = page.getByRole("region", { name: "Matched UTC window" });
    const ruleSource = page.getByRole("region", { name: "Settlement rules" }).locator("[aria-live=polite]");
    await expect(matched).toContainText("Live window");
    await expect(ruleSource).toContainText("Polymarket rule shown from the market listing.");
    const notice = await ruleSource.textContent();
    await page.clock.runFor((delay - 1) * 1_000);
    expect(rechecks).toBe(0);

    await writeFile(published, "rule-recovered");
    await Promise.all([
      page.waitForResponse(response => isImportRefresh(response.request(), market), { timeout: 4_000 }),
      page.clock.runFor(2_000),
    ]);
    expect(notice).toContain(`Try again in ${delay} seconds.`);
    await expect(ruleSource).toContainText("Both windows confirmed on-chain.");
    await expect(ruleSource).not.toContainText("Try again in");
    await expect(matched).toContainText("Live window");
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");
    expect(page.url()).toBe(url);
    await page.clock.runFor(70_000);
    expect(rechecks).toBe(1);
  });
}

test("offers a native recheck of the same selected market after a live rule conflict", async ({ browser, importServer }) => {
  const { base, published } = importServer;
  const path = `/compare?${new URLSearchParams({ market, side: "UP" })}`;
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });
  try {
    await writeFile(published, "rule-mismatched");
    const page = await context.newPage();
    await page.goto(`${base}${path}`);
    const matched = page.getByRole("region", { name: "Matched UTC window" });
    await expect(matched).toContainText("Pair contested");
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("The Polygon reporter is not bound to this BTC window");
    await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
    const retry = alert.getByRole("link", { name: "Recheck market pair" });
    await expect(retry).toHaveAttribute("href", path, { timeout: 1_500 });

    await writeFile(published, "rule-recovered");
    const navigation = page.waitForRequest(request => request.isNavigationRequest() && request.url() === `${base}${path}`);
    await retry.focus();
    await page.keyboard.press("Enter");
    expect((await navigation).method()).toBe("GET");
    await expect(matched).toContainText("Live window");
    await expect(page.getByText(/Both windows confirmed on-chain/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
    expect(page.url()).toBe(`${base}${path}`);
  } finally {
    await context.close();
  }
});

test("keeps manual import available when the one late automatic attempt fails", async ({ page, importServer }) => {
  const { base, published } = importServer;
  const initialUrl = `${base}/compare?${new URLSearchParams({ market: jupiter, side: "UP" })}`;
  const isRetry = (request: Request) => isImportRefresh(request, jupiter);
  await page.clock.install({ time: new Date("2026-12-03T19:16:00Z") });
  await page.goto(initialUrl);

  const retry = page.getByRole("link", { name: "Retry market import" });
  await expect(retry).toBeVisible();
  await setVisibility(page, "hidden");
  await page.clock.fastForward(310_000);

  await Promise.all([
    page.waitForResponse(response => isRetry(response.request())),
    setVisibility(page, "visible"),
  ]);
  await expect(retry).toBeEnabled();
  const unexpected = page.waitForRequest(isRetry, { timeout: 500 }).catch(() => undefined);
  await setVisibility(page, "hidden");
  await setVisibility(page, "visible");
  await page.clock.fastForward(24_000);
  expect(await unexpected).toBeUndefined();

  const [newTab] = await Promise.all([
    page.context().waitForEvent("page", { timeout: 5_000 }),
    retry.click({ modifiers: ["ControlOrMeta"] }),
  ]);
  try {
    await expect(newTab).toHaveURL(`${initialUrl}#opposing-positions`);
    await expect(newTab.getByRole("link", { name: "Retry market import" })).toBeVisible();
  } finally {
    await newTab.close();
  }
  expect(page.url()).toBe(initialUrl);

  await writeFile(published, "");
  await Promise.all([page.waitForRequest(isRetry, { timeout: 5_000 }), retry.click()]);
  await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("Live window");
  await expect(page.getByRole("region", { name: "Polymarket" }).getByRole("link", { name: /Open market/ })).toHaveAttribute("href", market);
  expect(page.url()).toBe(initialUrl);
});
