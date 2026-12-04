import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 320, height: 800 } });

const pendingKey = "settlement-check:pending-creation";
const pending = {
  market: "GLWqVSfoehLezSmHDL3Ah1cSWcuD6qESn28cbukqwtBq",
  signature: "1".repeat(64),
  lastValidBlockHeight: "200",
  plan: { authority: "11111111111111111111111111111111", name: "SD2 SLOT 1042 TX >= 16", endTime: 1791000060 },
};
const statusPath = "/api/markets/create";
const accountPath = `/api/markets/${pending.market}`;

async function seedPendingCreation(page: Page) {
  await page.addInitScript(({ key, value }) => {
    if (location.pathname === "/create") sessionStorage.setItem(key, JSON.stringify(value));
  }, { key: pendingKey, value: pending });
  const time = Date.parse("2026-12-03T22:00:00Z");
  await page.clock.install({ time: new Date(time) });
  await page.clock.pauseAt(new Date(time + 200));
}

test("keeps the original creation signature and waits for both rate-limit hints before reopening the market", async ({ page }) => {
  let statusReads = 0;
  let accountReads = 0;
  await seedPendingCreation(page);
  await page.route(url => url.pathname === statusPath, route => {
    expect(route.request().method()).toBe("GET");
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("signature")).toBe(pending.signature);
    expect(query.get("lastValidBlockHeight")).toBe(pending.lastValidBlockHeight);
    if (++statusReads === 1) return route.fulfill({ status: 503, headers: { "Retry-After": "10" }, body: "Throttled" });
    return route.fulfill({ json: { status: "finalized" } });
  });
  await page.route(url => url.pathname === accountPath, route => {
    if (++accountReads === 1) return route.fulfill({ status: 503, headers: { "Retry-After": "12" }, json: { error: "Throttled" } });
    if (accountReads === 2) return route.fulfill({ status: 503, headers: { "Retry-After": "invalid" }, json: { error: "Unavailable" } });
    return route.fulfill({ json: { ...pending.plan, address: pending.market } });
  });
  await page.route(url => url.pathname === "/" && url.searchParams.get("market") === pending.market, route => route.fulfill({
    contentType: "text/html",
    body: "<!doctype html><h1>Local test market</h1>",
  }));

  const firstStatus = page.waitForResponse(response => new URL(response.url()).pathname === statusPath);
  await page.goto("/create");
  await (await firstStatus).finished();
  await expect(page.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", new RegExp(pending.signature));

  async function expectNoStatusRead(delay: number) {
    const early = page.waitForRequest(request => new URL(request.url()).pathname === statusPath, { timeout: 500 }).catch(() => undefined);
    await page.clock.runFor(delay);
    expect(await early).toBeUndefined();
  }

  await expectNoStatusRead(9_000);
  expect(statusReads).toBe(1);
  const firstAccount = page.waitForResponse(response => new URL(response.url()).pathname === accountPath);
  await page.clock.runFor(1_100);
  await (await firstAccount).finished();

  await expectNoStatusRead(11_000);
  expect(statusReads).toBe(2);
  const secondAccount = page.waitForResponse(response => new URL(response.url()).pathname === accountPath);
  await page.clock.runFor(1_100);
  await (await secondAccount).finished();

  await expectNoStatusRead(3_000);
  await page.clock.runFor(1_200);
  await expect(page.getByRole("heading", { name: "Local test market" })).toBeVisible();
  await expect(page).toHaveURL(url => url.pathname === "/" && url.searchParams.get("market") === pending.market);
  expect(await page.evaluate(key => sessionStorage.getItem(key), pendingKey)).toBeNull();
  expect(statusReads).toBe(4);
  expect(accountReads).toBe(3);
});

for (const [status, message] of [
  ["failed", "Market creation failed on devnet."],
  ["expired", "The signed transaction expired."],
]) {
  test(`clears the pending creation when the status is ${status}`, async ({ page }) => {
    await seedPendingCreation(page);
    await page.route(url => url.pathname === statusPath, route => route.fulfill({ json: { status } }));
    await page.goto("/create");
    await expect(page.getByRole("region", { name: "Market creation" }).getByRole("alert")).toContainText(message);
    await expect(page.getByRole("link", { name: "View transaction" })).toHaveCount(0);
    expect(await page.evaluate(key => sessionStorage.getItem(key), pendingKey)).toBeNull();
  });
}

for (const [difference, account] of [
  ["address", { ...pending.plan, address: pending.plan.authority }],
  ["plan", { ...pending.plan, address: pending.market, endTime: pending.plan.endTime + 1 }],
] as const) {
  test(`keeps the pending signature when the finalized account has a different ${difference}`, async ({ page }) => {
    await seedPendingCreation(page);
    await page.route(url => url.pathname === statusPath, route => route.fulfill({ json: { status: "finalized" } }));
    await page.route(url => url.pathname === accountPath, route => route.fulfill({ json: account }));
    await page.goto("/create");
    await expect(page.getByRole("status")).toContainText("The finalized account does not match the approved market.");
    expect(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!).signature, pendingKey)).toBe(pending.signature);
  });
}

for (const { reason, hint, leavePage } of [
  { reason: "the timer cannot represent the delay", hint: "2147484", leavePage: false },
  { reason: "navigating away", hint: "10", leavePage: true },
]) {
  test(`stops automatic creation checks when ${reason}`, async ({ page }) => {
    await seedPendingCreation(page);
    let reads = 0;
    await page.route(url => url.pathname === statusPath, route => {
      expect(route.request().method()).toBe("GET");
      reads++;
      return route.fulfill({ status: 503, headers: { "Retry-After": hint }, json: { error: "Throttled" } });
    });
    const first = page.waitForResponse(response => new URL(response.url()).pathname === statusPath);
    await page.goto("/create");
    await (await first).finished();
    if (leavePage) {
      await page.getByRole("link", { name: "Compare", exact: true }).focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(url => url.pathname === "/compare");
    } else {
      await expect(page.getByRole("status")).toContainText("Check the original signature");
      await expect(page.getByRole("link", { name: "View transaction" })).toBeVisible();
    }
    await page.clock.runFor(15_000);
    expect(reads).toBe(1);
    expect(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!).signature, pendingKey)).toBe(pending.signature);
  });
}
