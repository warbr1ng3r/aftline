import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test as browserTest, type APIResponse, type Locator } from "@playwright/test";
import { retryAfterSeconds } from "../../lib/retry-after";
import capture from "../fixtures/forecast-receipt-concurrency.json" with { type: "json" };
import { allowClipboard } from "./fixtures/clipboard";

const market = "https://jup.ag/prediction/BISON-7VcbRw6Mcovd5vMsK1NChu2jeDXqX125uMQGe5u1TwY8";
const opening = "4r4VDdZkKBJ3w5Cde4qvCuWQQiB4eCqL9ntyMsD963iVtitERh8aLWkzJp2QWTPF8ieq7Z5FPMZPEW96TnnK7iSi";
const closing = "2GhhbJreGsXqA1GBULYMeHcA9BcNFT3d4Wc5Pn2sGmQrFXsHdq3ufpVPLxt7bDYFSi2mXaKDQxbdXw2wB2VbNd4U";
const report = "0x059c515a50754e86046d04ffe5c3a484743647bcc19d90919876a9a5a837c9b7";
const payout = "0x08a31067eb64de205fefdbae9069c64c1112bf405ec69edf9daf17692d2149cc";
const foreignClosing = "2ocDJbT2cEWkTUPHEtk5pdguY6yPF3zM3mHXeXXKBMg7uxuyEiaQuBFA47fvbHcXFAaxR9b3aaE9TjZNPrExtj2R";
const foreignPayout = "0x204df1a853e3ee5a72b526fcd16fb584b317319b08b649475876b046981ca0a2";
const foreignReport = "0x1ddd8d0b918f50df39b3aa8f99de8305347bed488dd9366e40374c03150a8543";
const receipt = [opening, closing, report, payout].join(",");

const test = browserTest.extend<{ pinnedServer: { base: string; mode: string } }>({
  pinnedServer: async ({ request }, use) => {
    const listener = createServer().listen(0, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("No local port available");
    listener.close();
    await once(listener, "close");

    const directory = await mkdtemp(join(tmpdir(), "aftline-pinned-catalog-"));
    const mode = join(directory, "catalog-mode");
    await writeFile(mode, "outage");
    const base = `http://127.0.0.1:${address.port}`;
    // Keep an earlier successful Gamma lookup from hiding the outage.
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
      await use({ base, mode });
    } finally {
      server.kill();
      await closed;
      await rm(directory, { recursive: true, force: true });
    }
  },
});

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated catalog failure fixture");

async function retryTarget(button: Locator) {
  return new URL(await button.evaluate((element: HTMLButtonElement) => {
    const form = element.form!;
    const target = new URL(form.action);
    const query = new URLSearchParams();
    for (const [name, value] of new FormData(form)) query.append(name, String(value));
    target.search = query.toString();
    return target.href;
  }));
}

test("keeps the verified Jupiter result while the pinned Polygon payout RPC is unavailable", async ({ browserName, page, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  await page.setViewportSize({ width: 320, height: 800 });
  const link = (token = receipt) => `${base}/compare?${new URLSearchParams({ market, receipt: token })}`;
  const window = page.getByRole("region", { name: "Matched UTC window" });
  const jupiter = page.getByRole("region", { name: "Jupiter Forecast" });
  const polymarket = page.getByRole("region", { name: "Polymarket" });

  await writeFile(mode, "payout-unavailable");
  await page.goto(link());
  await expect(window).toContainText("04:30–04:45");
  await expect(window).toContainText("Awaiting proof");
  await expect(jupiter.getByText("Matches the payout recorded on-chain")).toBeVisible();
  await expect(polymarket.getByText("Proof temporarily unavailable")).toBeVisible();
  await expect(polymarket.getByText("Matches the payout recorded on-chain")).toHaveCount(0);
  await expect(polymarket.getByText("Opening observation")).toHaveCount(0);
  await expect(polymarket.getByText("Closing observation")).toHaveCount(0);
  await expect(polymarket.getByText("Recalculated outcome")).toHaveCount(0);
  await expect(page.getByTestId("combined-payout")).toHaveCount(0);
  await expect(page.getByText(/of your 2 positions pay out/)).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Open receipt JSON/ })).toHaveCount(0);
  const retry = window.getByRole("button", { name: /Refresh finalized proofs/ });
  const retryUrl = await retryTarget(retry);
  expect(retryUrl.searchParams.get("receipt")).toBe(receipt);
  const comparisonCopy = page.getByRole("button", { name: "Copy comparison link", exact: true });
  const proofCopy = window.getByRole("button", { name: "Copy proof link", exact: true });
  await expect(comparisonCopy).toHaveCount(1, { timeout: 3_000 });
  await expect(proofCopy).toBeVisible();
  await expect(comparisonCopy).toBeVisible();

  await allowClipboard(page.context(), browserName);
  const up = page.getByRole("button", { name: "Jupiter UP", exact: true });
  await up.click();
  await proofCopy.focus();
  await page.keyboard.press("Enter");
  await expect(window.getByRole("button", { name: "Link copied" })).toBeVisible();
  const proof = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(proof.pathname).toBe("/compare");
  expect([...proof.searchParams]).toEqual([["market", market], ["receipt", receipt]]);
  await comparisonCopy.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".position-check").getByRole("button", { name: "Link copied" })).toBeVisible();
  const comparison = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(comparison.pathname).toBe(proof.pathname);
  expect([...comparison.searchParams]).toEqual([...proof.searchParams, ["side", "UP"]]);
  await expect(window.getByRole("button", { name: "Copy receipt link" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= globalThis.innerWidth)).toBe(true);
  const json = await page.request.get(`${base}/api/forecast/receipt?${new URLSearchParams({ market, receipt })}`);
  expect(json.status()).toBe(503);
  expect(await json.json()).toEqual({ error: expect.any(String) });

  await writeFile(mode, "outage");
  await page.goto(retryUrl.href);
  await expect(window).toContainText("Payouts verified");
  await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
  await expect(window.getByRole("button", { name: "Copy receipt link", exact: true })).toBeVisible();
  await expect(proofCopy).toHaveCount(0);
  await expect(up).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("link", { name: /Open receipt JSON/ })).toBeVisible();

  await writeFile(mode, "payout-unavailable");
  await page.goto(link([opening, closing, foreignReport, payout].join(",")));
  await expect(page.getByText("The Polygon price report is for a different question.")).toBeVisible();
  await expect(window).toHaveCount(0);
  await page.goto(link([opening, closing, report, foreignPayout].join(",")));
  await expect(page.getByText("This transaction belongs to a different Polymarket condition.")).toBeVisible();
  await expect(window).toHaveCount(0);

  await writeFile(mode, "payout-unavailable-foreign-condition");
  await page.goto(link());
  await expect(page.getByText("This transaction belongs to a different Polymarket condition.")).toBeVisible();
  await expect(window).toHaveCount(0);

  for (const invalidReport of ["payout-unavailable-noncanonical-report", "payout-unavailable-unfinalized-report"]) {
    await writeFile(mode, invalidReport);
    await page.goto(link());
    await expect(page.getByText("The Polygon RPCs have not confirmed the canonical transaction blocks.")).toBeVisible();
    await expect(window).toHaveCount(0);
  }
});

test("keeps the longest Jupiter backoff when a pinned opening and bounded account read both fail", async ({ browser, request, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  const api = new URL(capture.path, base);
  const comparison = new URL(`/compare${api.search}`, base);
  comparison.searchParams.set("side", "DOWN");
  comparison.hash = "opposing-positions";
  const receipt = comparison.searchParams.get("receipt");
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 568 } });
  try {
    const page = await context.newPage();
    const fault = "captured-proof-jupiter-split-backoff";
    await writeFile(mode, fault);
    const [, json] = await Promise.all([page.goto(comparison.href), request.get(api.href)]);
    expect(json.status()).toBe(503);
    expect(json.headers()["retry-after"]).toBe("61");
    const jupiter = page.getByRole("region", { name: "Jupiter Forecast", exact: true });
    const polygon = page.getByRole("region", { name: "Polymarket", exact: true });
    await expect(jupiter.getByRole("alert")).toContainText("Try again in 61 seconds.");
    await expect(jupiter.getByText("Matches the payout recorded on-chain")).toHaveCount(0);
    await expect(polygon.getByText("Matches the payout recorded on-chain")).toBeVisible();
    const verifiedVenue = page.getByRole("link", { name: "Polymarket settlement verified. View on-chain evidence", exact: true });
    await expect(verifiedVenue).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("link", { name: "Jupiter Forecast settlement verified. View on-chain evidence" })).toHaveCount(0);
    await expect(page.getByLabel("Hypothetical position payouts").getByText("Payout proof unavailable")).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
    const polygonEvidence = new URL(comparison);
    polygonEvidence.hash = "polymarket-proof";
    await verifiedVenue.press("Enter");
    await expect(page).toHaveURL(polygonEvidence.href);
    await expect(polygon).toBeFocused();
    for (const proof of capture.receipt.polymarket.proofs) {
      const link = polygon.getByRole("link", { name: proof.label });
      await expect(link).toBeInViewport({ ratio: 1 });
      await expect(link).toHaveAttribute("href", proof.url);
    }
    const reads = (await readFile(`${mode}.${fault}`, "utf8")).trim().split("\n");
    expect(reads.sort()).toEqual(["api.mainnet-beta.solana.com", "solana-rpc.publicnode.com"].flatMap(host =>
      [`${host} bounded account`, `${host} opening`]));
    const retry = page.getByRole("button", { name: "Refresh finalized proofs" });
    expect((await retryTarget(retry)).searchParams.get("receipt")).toBe(receipt);
    await writeFile(mode, "captured-proof-healthy");
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
    await expect(page.getByRole("link", { name: /settlement verified\. View on-chain evidence$/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Jupiter DOWN", exact: true })).toHaveAttribute("aria-pressed", "true");
    const recovered = await request.get(api.href);
    expect(recovered.status()).toBe(200);
    expect(await recovered.json()).toEqual(capture.receipt);

    await writeFile(mode, "captured-proof-jupiter-account-unavailable");
    await page.reload();
    await expect(jupiter.getByRole("alert")).toContainText("Try again in 19 seconds.");

    await writeFile(mode, "captured-proof-jupiter-account-conflict");
    await page.reload();
    await expect(jupiter.getByRole("alert")).toContainText("Transaction rejected");
    await expect(jupiter.getByRole("alert")).toContainText("The address is not a Jupiter Forecast market.");
    await expect(verifiedVenue).toBeInViewport({ ratio: 1 });
    await expect(page.getByLabel("Hypothetical position payouts").getByText("Payout proof rejected")).toBeInViewport({ ratio: 1 });
    await expect(jupiter.getByText("Matches the payout recorded on-chain")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("keeps pinned copies when only Polygon payout is unavailable with a healthy catalog", async ({ browser, page, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  await page.setViewportSize({ width: 320, height: 800 });
  await page.addInitScript(() => {
    let copied = "";
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (value: string) => { copied = value; },
      readText: async () => copied,
    } });
  });
  const link = new URL("/compare", base);
  link.search = new URLSearchParams({ market, receipt, side: "UP" }).toString();
  const strip = page.getByRole("region", { name: "Matched UTC window" });
  const positions = page.locator(".position-check");
  const payment = page.getByRole("region", { name: "Polymarket" });
  const up = positions.getByRole("button", { name: "Jupiter UP", exact: true });

  await writeFile(mode, "payout-unavailable-healthy-catalog");
  await page.goto(link.href);
  await expect(strip).toContainText("Awaiting proof");
  await expect(page.getByRole("region", { name: "Jupiter Forecast" }).getByText("Matches the payout recorded on-chain")).toBeVisible();
  await expect(payment.getByRole("alert")).toContainText("Proof temporarily unavailable");
  await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
  await page.setViewportSize({ width: 701, height: 800 });
  const pendingLeg = positions.locator(".facts > div").filter({ hasText: "Polymarket DOWN" });
  await expect(pendingLeg).toContainText("Payout proof unavailable");
  expect(await pendingLeg.locator("dt, dd").evaluateAll(cells => cells.every(cell => {
    const text = document.createRange();
    text.selectNodeContents(cell);
    const bounds = cell.getBoundingClientRect();
    return Array.from(text.getClientRects()).every(line => line.left >= bounds.left - 1 && line.right <= bounds.right + 1);
  }))).toBe(true);
  await page.setViewportSize({ width: 320, height: 800 });
  const proofCopy = strip.getByRole("button", { name: "Copy proof link", exact: true });
  await expect(proofCopy).toBeVisible({ timeout: 3_000 });
  await proofCopy.focus();
  await page.keyboard.press("Enter");
  await expect(strip.getByRole("button", { name: "Link copied" })).toBeVisible();
  const proof = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(proof.pathname).toBe("/compare");
  expect([...proof.searchParams]).toEqual([["market", market], ["receipt", receipt]]);

  await positions.getByRole("button", { name: "Copy comparison link", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(positions.getByRole("button", { name: "Link copied" })).toBeVisible();
  const comparison = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(comparison.href).toBe(`${link.href}#opposing-positions`);

  const refresh = strip.getByRole("button", { name: "Refresh finalized proofs" });
  expect((await retryTarget(refresh)).searchParams.get("receipt")).toBe(receipt);
  await writeFile(mode, "healthy");
  await refresh.click();
  await expect(strip).toContainText("Payouts verified");
  await expect(strip.getByRole("button", { name: "Copy receipt link" })).toBeVisible();
  await expect(up).toHaveAttribute("aria-pressed", "true");

  const receiver = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 800 } });
  try {
    const reopened = await receiver.newPage();
    await reopened.goto(comparison.href);
    await expect(reopened.getByText("Matches the payout recorded on-chain")).toHaveCount(2);
    await expect(reopened.getByRole("button", { name: "Jupiter UP", exact: true })).toHaveAttribute("aria-pressed", "true");
  } finally {
    await receiver.close();
  }

  async function expectUnpinnedMarketCopy() {
    await expect(proofCopy).toHaveCount(0);
    await strip.getByRole("button", { name: "Copy market link", exact: true }).click();
    await expect(strip.getByRole("button", { name: "Link copied" })).toBeVisible();
    const copied = new URL(await page.evaluate(() => navigator.clipboard.readText()));
    expect([...copied.searchParams]).toEqual([["market", market]]);
  }

  await writeFile(mode, "payout-unavailable-healthy-catalog");
  const foreign = new URL(link);
  foreign.searchParams.set("receipt", [opening, closing, report, foreignPayout].join(","));
  await page.goto(foreign.href);
  await expect(payment.getByRole("alert")).toContainText("This transaction belongs to a different Polymarket condition.");
  await expectUnpinnedMarketCopy();
  const copyRecheck = positions.getByRole("button", { name: "Copy market and positions to recheck", exact: true });
  await expect(positions.getByRole("button", { name: "Copy comparison link", exact: true })).toHaveCount(0);
  await copyRecheck.click();
  await expect(positions.getByRole("button", { name: "Link copied" })).toBeVisible();
  const foreignComparison = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect([...foreignComparison.searchParams]).toEqual([["market", market], ["side", "UP"]]);
  expect(foreignComparison.hash).toBe("#opposing-positions");

  const manual = new URL(link);
  manual.searchParams.set("jupiter", closing);
  await page.goto(manual.href);
  await expect(payment.getByRole("alert")).toContainText("Proof temporarily unavailable");
  await expectUnpinnedMarketCopy();
  await expect(positions.getByRole("button", { name: "Copy comparison link", exact: true })).toHaveCount(0);
});

test("serves only verified pinned settlements as JSON through RPC and catalog outages", async ({ request, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  const receiptUrl = new URL("/api/forecast/receipt", base);
  receiptUrl.search = new URLSearchParams({ market, receipt }).toString();
  const verified = {
    window: { opensAt: 1796358600, closesAt: 1796359500 },
    jupiter: {
      market: market.split("BISON-")[1],
      outcome: "DOWN", open: "52010.04063258216", close: "51785.155842372333",
      proofs: [
        { label: "Opening price transaction", url: `https://explorer.solana.com/tx/${opening}` },
        { label: "Closing price and outcome transaction", url: `https://explorer.solana.com/tx/${closing}` },
      ],
    },
    polymarket: {
      condition: "0x01c20675ce6dc2883d27085e44ffa8966b000000000000000000000000000000",
      slug: "btc-updown-15m-1796358600",
      outcome: "DOWN", open: "52019.411450341546262528", close: "51851.32574079337889792",
      proofs: [
        { label: "Price report transaction", url: `https://polygon.blockscout.com/tx/${report}` },
        { label: "Payout transaction", url: `https://polygon.blockscout.com/tx/${payout}` },
      ],
    },
  };
  for (const upstream of ["outage", "rpc-primary"]) {
    await writeFile(mode, upstream);
    let response = await request.get(receiptUrl.href);
    const retryAfter = response.status() === 503 ? retryAfterSeconds(response.headers()["retry-after"] ?? null) : undefined;
    if (retryAfter !== undefined && retryAfter <= 15) {
      // The public alternate can throttle a healthy check. Give it one bounded retry at its advertised time.
      await delay(retryAfter * 1_000 + 1);
      response = await request.get(receiptUrl.href);
    }
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toContain("no-store");
    expect(await response.json()).toEqual(verified);
  }

  await writeFile(mode, "outage");
  for (const pins of [[opening, foreignClosing, report, payout], [opening, closing, report, foreignPayout]]) {
    const foreign = new URL(receiptUrl);
    foreign.searchParams.set("receipt", pins.join(","));
    expect((await request.get(foreign.href)).status()).toBe(422);
  }
  await writeFile(mode, "before-close");
  const pending = await request.get(receiptUrl.href);
  expect(pending.status()).toBe(202);
  expect(await pending.json()).toEqual({ status: "pending" });

  await writeFile(mode, "rpc-offline");
  const offline = await request.get(receiptUrl.href);
  expect(offline.status()).toBe(503);
  expect(await offline.json()).toEqual({ error: expect.any(String) });
  for (const query of [
    new URLSearchParams({ receipt }), new URLSearchParams({ market }),
    new URLSearchParams([["market", market], ["market", market], ["receipt", receipt]]),
    new URLSearchParams([["market", market], ["receipt", receipt], ["receipt", receipt]]),
    new URLSearchParams({ market: `${market}?ref=example`, receipt }),
    new URLSearchParams({ market, receipt: "invalid" }),
  ]) {
    const malformed = new URL(receiptUrl);
    malformed.search = query.toString();
    expect((await request.get(malformed.href)).status()).toBe(400);
  }
});

test("preserves catalog backoff while a shared proof is unavailable", async ({ browser, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const market = `https://jup.ag/prediction/BISON-${capture.receipt.jupiter.market}`;
    const receipt = [capture.receipt.jupiter, capture.receipt.polymarket].flatMap(({ proofs }) =>
      proofs.map(({ url }) => new URL(url).pathname.split("/").at(-1))).join(",");
    const link = new URL(`/compare?${new URLSearchParams({ market, receipt, side: "UP" })}`, base);
    link.hash = "opposing-positions";
    const strip = page.getByRole("region", { name: "Matched UTC window" });
    const up = page.getByRole("button", { name: "Jupiter UP", exact: true });

    await writeFile(mode, "captured-proof-catalog-backoff-total");
    await page.goto(link.href);
    const retryImport = page.getByRole("link", { name: "Retry market import" });
    await expect(retryImport).toBeVisible();
    await expect(retryImport).toHaveAttribute("href", `/compare/refresh${link.search}`);
    await expect(page.getByRole("alert")).toContainText("Try again in 67 seconds.", { timeout: 2_000 });
    await expect(strip).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);

    await writeFile(mode, "captured-proof-catalog-backoff-partial");
    const redirected = page.waitForResponse(response => response.url() === `${base}/compare/refresh${link.search}`);
    await retryImport.press("Enter");
    expect((await redirected).status()).toBe(303);
    await expect(page).toHaveURL(link.href);
    const positions = page.locator("#opposing-positions");
    await expect(positions).toBeInViewport();
    await expect(positions).toBeFocused();
    await expect(strip).toContainText("Awaiting proof");
    await expect(up).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("region", { name: "Polymarket" }).getByRole("alert"))
      .toContainText("Try again in 67 seconds.", { timeout: 2_000 });
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);

    const refresh = strip.getByRole("button", { name: "Refresh finalized proofs" });
    await writeFile(mode, "captured-proof-catalog-backoff-jupiter");
    await refresh.press("Enter");
    await expect(strip).toContainText("Awaiting proof");
    await expect(up).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("region", { name: "Polymarket" }).getByText("Matches the payout recorded on-chain")).toBeVisible();
    await expect(page.getByRole("region", { name: "Jupiter Forecast" }).getByRole("alert"))
      .toContainText("Try again in 67 seconds.", { timeout: 2_000 });
    await expect(page.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);

    await writeFile(mode, "captured-proof-healthy");
    await refresh.press("Enter");
    await expect(strip).toContainText("Payouts verified");
    await expect(up).toHaveAttribute("aria-pressed", "true");
    const exportLink = page.getByRole("link", { name: "Open receipt JSON" });
    const exported = new URL((await exportLink.getAttribute("href"))!, base);
    expect(exported.searchParams.get("receipt")).toBe(receipt);
    const response = await context.request.get(exported.href);
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual(capture.receipt);
  } finally {
    await context.close();
  }
});

test("preserves shared Polygon backoff across the comparison and receipt endpoints", async ({ request, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  const jsonUrl = new URL(capture.path, base);
  const links = { html: new URL(`/compare${jsonUrl.search}`, base).href, json: jsonUrl.href };
  const verify = async (html: APIResponse, json: APIResponse) => {
    expect(html.status()).toBe(200);
    expect(await html.text()).toContain("Try again in 67 seconds.");
    expect(json.status()).toBe(503);
    expect(json.headers()["retry-after"]).toBe("67");
    expect(await json.json()).toEqual({ error: expect.stringContaining("Polygon evidence") });
  };

  for (const owner of ["html", "json"] as const) {
    const scenario = `captured-proof-shared-${owner}`;
    const mark = (event: string) => `${mode}.${scenario}.${event}`;
    const waitFor = (event: string) => expect.poll(() => readFile(mark(event)).then(() => true, () => false)).toBe(true);
    await writeFile(mode, scenario);
    const first = request.get(links[owner]);
    await waitFor("payout");
    await waitFor("first-report");
    const second = request.get(links[owner === "html" ? "json" : "html"]);
    try {
      await waitFor("second-report");
    } finally {
      await writeFile(mark("release"), "");
    }
    const [initiated, shared] = await Promise.all([first, second]);
    await verify(owner === "html" ? initiated : shared, owner === "html" ? shared : initiated);
  }

  await writeFile(mode, "captured-proof-shared-serial");
  await verify(await request.get(links.html), await request.get(links.json));
});

test("shares unfinished Polygon block reads across comparison and receipt requests", async ({ request, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  const jsonUrl = new URL(capture.path, base);
  const htmlUrl = new URL(`/compare${jsonUrl.search}`, base);
  const blocks = capture.captured.flatMap(record => record.method === "eth_getBlockByNumber" ? [record.param] : []);
  expect(blocks).toHaveLength(3);
  const expectedReads = blocks.map(block => `polygon.drpc.org ${block} false`).sort();
  await writeFile(mode, "captured-proof-healthy");
  // Initialize both route bundles and the pair lookup before measuring overlapping proof reads.
  expect((await request.get(htmlUrl.href)).status()).toBe(200);
  expect((await request.get(jsonUrl.href)).status()).toBe(200);

  for (const phase of ["first", "later"] as const) {
    const scenario = `captured-proof-block-count-${phase}`;
    await writeFile(mode, scenario);
    const [html, json] = await Promise.all([request.get(htmlUrl.href), request.get(jsonUrl.href)]);
    expect(html.status()).toBe(200);
    expect(await html.text()).toContain("Payouts verified");
    expect(json.status()).toBe(200);
    expect(await json.json()).toEqual(capture.receipt);
    expect((await readFile(`${mode}.${scenario}`, "utf8")).trim().split("\n").sort()).toEqual(expectedReads);
  }
});

test("shares a finalized reporter read across receipt routes and retries it after a rate limit", async ({ request, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  const jsonUrl = new URL(capture.path, base);
  const htmlUrl = new URL(`/compare${jsonUrl.search}`, base);
  await writeFile(mode, "captured-proof-healthy");
  expect((await request.get(htmlUrl.href)).status()).toBe(200);
  expect((await request.get(jsonUrl.href)).status()).toBe(200);

  for (const phase of ["first", "limited", "recovered"] as const) {
    const scenario = `captured-proof-reporter-count-${phase}`;
    await writeFile(mode, scenario);
    const [html, json] = await Promise.all([request.get(htmlUrl.href), request.get(jsonUrl.href)]);
    expect(html.status()).toBe(200);
    const reads = (await readFile(`${mode}.${scenario}`, "utf8")).trim().split("\n");
    if (phase === "limited") {
      expect(await html.text()).toContain("Try again in 67 seconds.");
      expect(json.status()).toBe(503);
      expect(json.headers()["retry-after"]).toBe("67");
      expect(reads).toEqual(["polygon.drpc.org finalized", "polygon-bor-rpc.publicnode.com finalized"]);
    } else {
      expect(await html.text()).toContain("Payouts verified");
      expect(json.status()).toBe(200);
      expect(await json.json()).toEqual(capture.receipt);
      expect(reads).toEqual(["polygon.drpc.org finalized"]);
    }
  }
});

test.describe("proof retries without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("refreshes the same anchored position through close and retries its finalized proofs", async ({ page, pinnedServer }) => {
    const { base, mode } = pinnedServer;
    const url = new URL(capture.path, base);
    url.pathname = "/compare";
    url.searchParams.set("side", "UP");
    const requestUrl = url.href;
    const refreshUrl = `${base}/compare/refresh${url.search}`;
    url.hash = "opposing-positions";
    await page.setViewportSize({ width: 320, height: 568 });
    await writeFile(mode, "captured-proof-manual-live");
    await page.goto(url.href);
    const window = page.getByRole("region", { name: "Matched UTC window" });
    const up = page.getByRole("button", { name: "Jupiter UP", exact: true });
    const verifiedVenue = page.getByRole("link", { name: "Jupiter Forecast settlement verified. View on-chain evidence", exact: true });
    const evidenceJump = page.getByRole("link", { name: /settlement verified\. View on-chain evidence$/ });
    await expect(window).toContainText("06:30–06:45");
    await expect(window).toContainText("Live window");
    await expect(up).toBeInViewport({ ratio: 1 });
    await expect(evidenceJump).toHaveCount(0);

    for (const [label, phase, status] of [
      ["Refresh window status", "partial", "Awaiting proof"],
      ["Refresh finalized proofs", "healthy", "Payouts verified"],
    ]) {
      await writeFile(mode, `captured-proof-${phase}`);
      const refresh = window.getByRole("button", { name: label });
      await refresh.focus();
      await expect(refresh).toBeFocused();
      const [response, redirect] = await Promise.all([
        page.waitForResponse(item => item.request().isNavigationRequest() && item.url() === requestUrl, { timeout: 5_000 }),
        page.waitForResponse(item => item.request().isNavigationRequest() && item.url() === refreshUrl, { timeout: 5_000 }),
        page.keyboard.press("Enter"),
      ]);
      expect(redirect.request().method()).toBe("GET");
      expect(redirect.status()).toBe(303);
      expect(redirect.headers()["cache-control"]).toBe("no-store");
      expect(redirect.headers().location).toBe(`${url.pathname}${url.search}${url.hash}`);
      expect(response.request().method()).toBe("GET");
      expect(response.status()).toBe(200);
      await expect(page).toHaveURL(url.href);
      await expect(window).toContainText(status);
      await expect(up).toHaveAttribute("aria-pressed", "true");
      await expect(up).toBeInViewport({ ratio: 1 });
      if (phase === "partial") {
        await expect(verifiedVenue).toBeInViewport({ ratio: 1 });
        await expect(evidenceJump).toHaveCount(1);
        await expect(page.getByLabel("Hypothetical position payouts").getByText("Payout proof unavailable")).toBeInViewport({ ratio: 1 });
        await expect(window.getByRole("link", { name: "Open receipt JSON" })).toHaveCount(0);
        const jupiterEvidence = new URL(url);
        jupiterEvidence.hash = "jupiter-proof";
        await verifiedVenue.press("Enter");
        await expect(page).toHaveURL(jupiterEvidence.href);
        const jupiter = page.getByRole("region", { name: "Jupiter Forecast", exact: true });
        await expect(jupiter).toBeFocused();
        for (const proof of capture.receipt.jupiter.proofs) {
          const link = jupiter.getByRole("link", { name: proof.label });
          await expect(link).toBeInViewport({ ratio: 1 });
          await expect(link).toHaveAttribute("href", proof.url);
        }
      } else {
        await expect(evidenceJump).toHaveCount(0);
      }
    }

    await expect(page.getByText("1 of your 2 positions pay out")).toBeInViewport({ ratio: 1 });
    await expect(window.getByRole("link", { name: "Open receipt JSON" })).toHaveAttribute("href", capture.path);
  });

  test("shows the Polygon retry delay once and recovers the same payout", async ({ page, pinnedServer, request }) => {
    const { base, mode } = pinnedServer;
    const jsonUrl = new URL(capture.path, base);
    const link = new URL(`/compare${jsonUrl.search}`, base);
    const window = page.getByRole("region", { name: "Matched UTC window" });
    const jupiter = page.getByRole("region", { name: "Jupiter Forecast" });
    const polygon = page.getByRole("region", { name: "Polymarket" });
    const alert = polygon.getByRole("alert");

    await writeFile(mode, "captured-proof-import");
    const importLink = new URL(link);
    importLink.searchParams.delete("receipt");
    expect((await page.goto(importLink.href))?.status()).toBe(200);
    const importAlert = page.getByRole("region", { name: "Import a market pair" }).getByRole("alert");
    await expect(importAlert).toContainText("The Polymarket catalog is temporarily unavailable. Try again in 12 seconds.", { timeout: 1_000 });
    await expect(importAlert.getByRole("link", { name: "Retry market import" })).toHaveAttribute("href", `${importLink.pathname}${importLink.search}`);

    for (const [phase, message, delay] of [
      ["partial", "The finalized Polymarket payout is temporarily unavailable.", "1 second"],
      ["finality", "The Polymarket payout has not reached finalized commitment.", "61 seconds"],
      ["rate-limit", "Polygon evidence is temporarily unavailable from the public RPC endpoints.", "61 seconds"],
    ]) {
      await writeFile(mode, `captured-proof-${phase}`);
      expect((await page.goto(link.href))?.status()).toBe(200);
      await expect(window).toContainText("Awaiting proof");
      await expect(jupiter.getByText("Matches the payout recorded on-chain")).toBeVisible();
      await expect(window.getByRole("link", { name: /Open receipt JSON/ })).toHaveCount(0);
      await expect(alert).toContainText(message);
      await expect(alert).toContainText(`Try again in ${delay}.`, { timeout: 1_000 });
      expect((await alert.innerText()).match(/Try again in /g)).toHaveLength(1);
    }

    await writeFile(mode, "captured-proof-healthy");
    const retry = window.getByRole("button", { name: /Refresh finalized proofs/ });
    expect((await retryTarget(retry)).href).toBe(link.href);
    const [recovered] = await Promise.all([page.waitForNavigation(), retry.click()]);
    expect(recovered?.status()).toBe(200);
    await expect(window).toContainText("Payouts verified");
    await expect(alert).toHaveCount(0);
    await expect(polygon.getByText("Matches the payout recorded on-chain")).toBeVisible();
    for (const { label, url } of [...capture.receipt.jupiter.proofs, ...capture.receipt.polymarket.proofs]) {
      await expect(page.getByRole("link", { name: new RegExp(label) })).toHaveAttribute("href", url);
    }
    const json = await request.get(jsonUrl.href);
    expect(json.status()).toBe(200);
    expect(await json.json()).toEqual(capture.receipt);
  });
});

test.describe("market closing during import", () => {
  test.use({ javaScriptEnabled: false });

  test("verifies both finalized payouts on the first response", async ({ page, pinnedServer }) => {
    const { base, mode } = pinnedServer;
    await writeFile(mode, "closing-during-import");
    const url = `${base}/compare?${new URLSearchParams({ market, receipt, side: "UP" })}`;
    expect((await page.goto(url))?.status()).toBe(200);

    const window = page.getByRole("region", { name: "Matched UTC window" });
    await expect(window).toContainText("04:30–04:45");
    await expect(window).toContainText("Window closed");
    await expect(window).toContainText("Payouts verified");
    await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");
    const json = await window.getByRole("link", { name: /Open receipt JSON/ }).getAttribute("href");
    expect(new URL(json!, base).searchParams.get("receipt")).toBe(receipt);
  });
});

test.describe("market closing during Polygon rule verification", () => {
  test.use({ javaScriptEnabled: false });

  test("opens finalized proofs from the live window without JavaScript", async ({ page, pinnedServer }) => {
    const { base, mode } = pinnedServer;
    const query = new URLSearchParams({ market, receipt, side: "UP" });
    const path = `/compare?${query}`;
    const window = page.getByRole("region", { name: "Matched UTC window" });
    const verified = page.getByText("Matches the payout recorded on-chain", { exact: true });

    await writeFile(mode, "reporter-live");
    await page.goto(`${base}${path}`);
    await expect(window).toContainText("Live window");
    await expect(verified).toHaveCount(0);
    const refresh = window.getByRole("button", { name: "Refresh window status" });
    expect((await retryTarget(refresh)).href).toBe(`${base}/compare/refresh?${query}`);

    await writeFile(mode, "outage");
    await refresh.focus();
    await expect(refresh).toBeFocused();
    const request = page.waitForRequest(request => request.isNavigationRequest() && request.url() === `${base}${path}`);
    await page.keyboard.press("Enter");
    expect((await request).method()).toBe("GET");
    await expect(page).toHaveURL(`${base}${path}#opposing-positions`);
    await expect(window).toContainText("Payouts verified");
    await expect(verified).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");
    const json = await window.getByRole("link", { name: /Open receipt JSON/ }).getAttribute("href");
    expect(new URL(json!, base).searchParams.get("receipt")).toBe(receipt);
  });

  test("defers manual settlement transaction checks until the window closes", async ({ page, pinnedServer }) => {
    const { base, mode } = pinnedServer;
    const url = new URL(capture.path, base);
    url.pathname = "/compare";
    url.searchParams.set("jupiter", capture.receipt.jupiter.proofs[1].url.split("/").at(-1)!);
    url.searchParams.set("polymarket", capture.receipt.polymarket.proofs[1].url.split("/").at(-1)!);
    url.searchParams.set("side", "UP");

    const payoutReads = `${mode}.before-close-payout-reads`;
    await writeFile(payoutReads, "");
    await writeFile(mode, "captured-proof-manual-live");
    expect((await page.goto(url.href))?.status()).toBe(200);
    const window = page.getByRole("region", { name: "Matched UTC window" });
    await expect(window).toContainText("Live window");
    expect(await readFile(payoutReads, "utf8")).toBe("");
    const verified = page.getByText("Matches the payout recorded on-chain", { exact: true });
    await expect(verified).toHaveCount(0);
    await expect(window.getByRole("link", { name: /Open receipt JSON/ })).toHaveCount(0);
    const refresh = window.getByRole("button", { name: "Refresh window status" });
    const retry = await retryTarget(refresh);
    expect(Object.fromEntries(retry.searchParams)).toEqual(Object.fromEntries(url.searchParams));

    await writeFile(mode, "captured-proof-healthy");
    await refresh.focus();
    await page.keyboard.press("Enter");
    await expect(window).toContainText("Payouts verified");
    await expect(verified).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");
    await expect(window.getByRole("link", { name: /Open receipt JSON/ })).toHaveCount(0);
  });

  test("starts payout verification if the reserve RPC returns after close", async ({ page, pinnedServer }) => {
    const { base, mode } = pinnedServer;
    const url = `${base}/compare?${new URLSearchParams({ market, receipt, side: "UP" })}`;
    const window = page.getByRole("region", { name: "Matched UTC window" });
    const payouts = page.getByText("Matches the payout recorded on-chain", { exact: true });

    await writeFile(mode, "reporter-live");
    await page.goto(url);
    await expect(window).toContainText("Live window");
    await expect(page.getByText(/Both windows confirmed on-chain/)).toBeVisible();
    await expect(payouts).toHaveCount(0);
    expect(await readFile(`${mode}.before-close-rpc`, "utf8")).toBe("polygon.drpc.org eth_call\n");

    await writeFile(`${mode}.before-close-rpc`, "");
    await writeFile(mode, "reporter-close");
    await page.goto(url);
    expect(await readFile(`${mode}.before-close-rpc`, "utf8"))
      .toBe("polygon.drpc.org eth_call\npolygon-bor-rpc.publicnode.com eth_call\n");
    await expect(window).toContainText("Window closed");
    await expect(window).toContainText("Payouts verified");
    await expect(payouts).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");
  });

  test("keeps a conflicting reporter rule contested after the window closes", async ({ page, pinnedServer }) => {
    const { base, mode } = pinnedServer;
    await writeFile(mode, "reporter-close-conflict");
    await page.goto(`${base}/compare?${new URLSearchParams({ market, receipt })}`);
    const window = page.getByRole("region", { name: "Matched UTC window" });
    await expect(window).toContainText("Window closed");
    await expect(window).toContainText("Pair contested");
    await expect(page.getByText(/The Polygon reporter is not bound to this BTC window/)).toBeVisible();
    await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(0);
  });
});

test("verifies a pinned settlement from real chain records with the catalog offline", async ({ page, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  const link = (query: Record<string, string>) => `${base}/compare?${new URLSearchParams(query)}`;
  await page.goto(link({ market, receipt, side: "UP" }));
  const window = page.getByRole("region", { name: "Matched UTC window" });
  await expect(window).toContainText("04:30–04:45");
  await expect(window).toContainText("Payouts verified");
  await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("link", { name: /Closing price and outcome transaction/ })).toHaveAttribute("href", `https://explorer.solana.com/tx/${closing}`);
  await expect(page.getByRole("link", { name: /Payout transaction/ })).toHaveAttribute("href", `https://polygon.blockscout.com/tx/${payout}`);

  await page.goto(link({ market }));
  await expect(page.getByText("The Polymarket catalog is temporarily unavailable.")).toBeVisible();
  await expect(window).toHaveCount(0);

  await page.goto(link({ market: `${market}?ref=example`, receipt }));
  await expect(page.getByText("The Polymarket catalog is temporarily unavailable.")).toBeVisible();
  await expect(window).toHaveCount(0);

  await writeFile(mode, "before-close");
  await page.goto(link({ market, receipt }));
  await expect(page.getByText("The Polymarket catalog is temporarily unavailable.")).toBeVisible();
  await expect(window).toHaveCount(0);
});

test("verifies the same pinned settlement when a successful catalog response is unreadable", async ({ page, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  const link = (query: Record<string, string>) => `${base}/compare?${new URLSearchParams(query)}`;
  const window = page.getByRole("region", { name: "Matched UTC window" });
  for (const fault of ["truncated", "corrupt"]) {
    await writeFile(mode, fault);
    await page.goto(link({ market, receipt }));
    await expect(window).toContainText("04:30–04:45");
    await expect(window).toContainText("Payouts verified");
    await expect(page.getByRole("link", { name: /Payout transaction/ })).toHaveAttribute("href", `https://polygon.blockscout.com/tx/${payout}`);
  }
  await page.goto(link({ market }));
  await expect(page.getByText("The Polymarket catalog is temporarily unavailable.")).toBeVisible();
  await expect(window).toHaveCount(0);

  await writeFile(mode, "healthy");
  await page.goto(link({ market, receipt }));
  await expect(window).toContainText("Payouts verified");
  await expect(page.getByRole("link", { name: /Payout transaction/ })).toHaveAttribute("href", `https://polygon.blockscout.com/tx/${payout}`);
});

test("verifies a closed pinned settlement after the catalog removes its listing", async ({ page, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  const link = (query: Record<string, string>) => `${base}/compare?${new URLSearchParams(query)}`;
  const window = page.getByRole("region", { name: "Matched UTC window" });
  const missing = page.getByText("Polymarket has no BTC 15-minute market for this exact window yet.");
  const retry = page.getByRole("link", { name: "Retry market import" });
  await writeFile(mode, "missing");
  await page.goto(link({ market, receipt, side: "UP" }));
  await expect(window).toContainText("04:30–04:45");
  await expect(window).toContainText("Payouts verified");
  await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Jupiter UP" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("1 of your 2 positions pay out", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /Closing price and outcome transaction/ })).toHaveAttribute("href", `https://explorer.solana.com/tx/${closing}`);
  await expect(page.getByRole("link", { name: /Payout transaction/ })).toHaveAttribute("href", `https://polygon.blockscout.com/tx/${payout}`);

  for (const url of [link({ market }), link({ market: `${market}?ref=example`, receipt })]) {
    await page.goto(url);
    await expect(missing).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(window).toHaveCount(0);
  }

  await page.goto(link({ market, receipt: [opening, closing, report].join(",") }));
  await expect(page.getByText("Shared receipt rejected. Its transaction identifiers are invalid.")).toBeVisible();
  await expect(window).toHaveCount(0);

  await page.goto(link({ market, receipt: [opening, closing, report, foreignPayout].join(",") }));
  await expect(page.getByText("This transaction belongs to a different Polymarket condition.")).toBeVisible();
  await expect(window).toHaveCount(0);

  // The market's account is compacted, so a shared receipt with a foreign settlement proves nothing: the page
  // names the transaction and shows no result and no share control.
  await page.goto(link({ market, receipt: [opening, foreignClosing, report, payout].join(",") }));
  await expect(page.getByText("This transaction belongs to a different Jupiter Forecast market.")).toBeVisible();
  await expect(window).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Copy (receipt|market) link/ })).toHaveCount(0);

  await writeFile(mode, "missing-before-close");
  await page.goto(link({ market, receipt }));
  await expect(missing).toBeVisible();
  await expect(retry).toBeVisible();
  await expect(window).toHaveCount(0);
});

test("rejects foreign or ambiguous payout evidence and contradictory catalog data", async ({ page, pinnedServer }) => {
  const { base, mode } = pinnedServer;
  const link = (token: string) => `${base}/compare?${new URLSearchParams({ market, receipt: token })}`;
  await page.goto(link([opening, closing, report, foreignPayout].join(",")));
  await expect(page.getByText("This transaction belongs to a different Polymarket condition.")).toBeVisible();

  await page.goto(link([opening, closing, foreignReport, payout].join(",")));
  await expect(page.getByText("The Polygon price report is for a different question.")).toBeVisible();

  await writeFile(mode, "ambiguous");
  await page.goto(link(receipt));
  await expect(page.getByText("The Polymarket event could not be identified unambiguously.")).toBeVisible();

  for (const fault of ["conflict", "mixed-conflict"]) {
    await writeFile(mode, fault);
    await page.goto(link(receipt));
    await expect(page.getByText(/The Polymarket contract could not be matched by exact window/)).toBeVisible();
    await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(0);
  }

  await writeFile(mode, "foreign-condition");
  await page.goto(link(receipt));
  await expect(page.getByText("This transaction belongs to a different Polymarket condition.")).toBeVisible();
  await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(0);
});
