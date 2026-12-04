import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test as browserTest, type Page, type Request } from "@playwright/test";

const market = "https://polymarket.com/event/btc-updown-15m-1796325300";
const jupiter = "https://jup.ag/prediction/BISON-4cSdaNzQtg8Dmf1BHypZr75TN33QhyEgPUzTJMqcQQ2w";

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

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated live market catalog fixture");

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
    await expect(page.getByRole("button", { name: "Retry market import" })).toBeVisible();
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
    expect(page.url()).toBe(initialUrl);
  } finally {
    resume.resolve();
  }
});

test("keeps retrying a pending import when the device clock jumps forward", async ({ page, importServer }) => {
  const { base, published } = importServer;
  await page.clock.install({ time: new Date("2026-12-03T19:16:00Z") });
  await page.goto(`${base}/compare?live=1`);
  await expect(page.getByRole("button", { name: "Retry market import" })).toBeVisible();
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

test("keeps manual import available when the one late automatic attempt fails", async ({ page, importServer }) => {
  const { base, published } = importServer;
  const initialUrl = `${base}/compare?${new URLSearchParams({ market: jupiter })}`;
  const isRetry = (request: Request) => isImportRefresh(request, jupiter);
  await page.clock.install({ time: new Date("2026-12-03T19:16:00Z") });
  await page.goto(initialUrl);

  const retry = page.getByRole("button", { name: "Retry market import" });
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

  await writeFile(published, "");
  await Promise.all([page.waitForRequest(isRetry), retry.click()]);
  await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("Live window");
  await expect(page.getByRole("region", { name: "Polymarket" }).getByRole("link", { name: /Open market/ })).toHaveAttribute("href", market);
  expect(page.url()).toBe(initialUrl);
});
