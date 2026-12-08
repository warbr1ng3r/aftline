import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test as browserTest, type Request } from "@playwright/test";
import card from "../fixtures/world-live-window.json" with { type: "json" };

// The World–Polymarket card of the 14:45–15:00 UTC window on 2026-12-06, settled DOWN on both venues. Its live link
// names the window alone and finds the World settlement in the market's finalized history; the archived card pins it.
const archived = new URLSearchParams(card.link);
const live = new URLSearchParams((["world", "opening", "window", "condition"] as const).map(name => [name, card.link[name]]));
const primary = "api.mainnet-beta.solana.com";
const reserve = "solana-rpc.publicnode.com";
const archive = "api.mainnet.solana.com";

async function localPort() {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No local port available");
  listener.close();
  await once(listener, "close");
  return address.port;
}

const test = browserTest.extend<{ outageServer: { base: string; mode: string; calls: string } }>({
  outageServer: async ({ request }, use) => {
    const port = await localPort();
    const directory = await mkdtemp(join(tmpdir(), "aftline-world-outage-"));
    const mode = join(directory, "mode");
    const base = `http://127.0.0.1:${port}`;
    const server = spawn(process.execPath, [
      "--require", "./tests/browser/fixtures/world-outage.cjs",
      "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port),
    ], { env: { ...process.env, AFTLINE_WORLD_OUTAGE_FILE: mode }, stdio: "inherit" });
    const closed = once(server, "close");
    try {
      await expect.poll(async () => (await request.get(base).catch(() => undefined))?.ok()).toBe(true);
      await use({ base, mode, calls: `${mode}.calls` });
    } finally {
      server.kill();
      await closed;
      await rm(directory, { recursive: true, force: true });
    }
  },
});

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated server for the RPC outages");

test("opens a mobile World example in one click and keeps it through close and recovery without JavaScript", async ({ browser, outageServer }) => {
  const { base, mode } = outageServer;
  const clock = `${mode}.clock`;
  await writeFile(clock, String((Number(card.link.window) + 60) * 1_000));
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    await page.goto(`${base}/compare/world?${live}`);
    const status = page.getByRole("region", { name: "Matched UTC window" }).getByRole("status");
    const window = page.getByTestId("window-time");
    const originalWindow = await window.textContent();
    await expect(status).toHaveText("Live window");
    const example = page.getByRole("link", { name: "Try $102 in this window" });
    await expect(example).toBeInViewport({ ratio: 1 });
    await example.click();
    expect(new URL(page.url()).searchParams.get("side")).toBe("DOWN");
    await expect(page.getByTestId("risk-agreement")).toHaveText("If both settle the same way, payout $100.00, net −$2.00 before fees.");
    await expect(page.getByTestId("risk-possible")).toHaveText(
      "Possible loss $102.00 before fees if World settles UP and Polymarket settles DOWN: both of your positions would pay $0.");
    await expect(page.getByTestId("risk-possible")).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("risk-actual")).toHaveCount(0);

    await writeFile(mode, "polygon-all-503");
    await rm(clock);
    await page.getByRole("button", { name: "Refresh window status ↗" }).click();
    await expect(window).toHaveText(originalWindow!);
    await expect(status).toHaveText("Awaiting proof");
    await expect(page.getByTestId("risk-agreement")).toHaveCount(0);
    await expect(page.getByTestId("risk-status")).toContainText("The Polymarket payout proof is temporarily unavailable.");
    await expect(page.getByTestId("risk-actual")).toHaveCount(0);

    await rm(mode);
    await page.getByRole("button", { name: "Refresh finalized proofs ↗" }).click();
    await expect(window).toHaveText(originalWindow!);
    await expect(status).toHaveText("Payouts verified");
    await expect(page.getByRole("button", { name: "World DOWN", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("risk-net")).toHaveText("−$2.00");
    await expect(page.getByTestId("risk-records").getByRole("link")).toHaveCount(2);
  } finally {
    await context.close();
  }
});

test("keeps the World payout while every Polygon RPC is down, then verifies both through the page's own refresh", async ({ page, outageServer }) => {
  const { base, mode } = outageServer;
  const strip = page.getByRole("region", { name: "Matched UTC window" });
  const status = strip.getByRole("status");
  const sentence = strip.locator(".outcome-sentence");
  const world = page.getByRole("region", { name: "World", exact: true });
  const polymarket = page.getByRole("region", { name: "Polymarket", exact: true });
  const alert = page.getByRole("main").getByRole("alert");
  const payouts = page.getByLabel("Hypothetical position payouts");
  const refresh = page.getByRole("button", { name: "Refresh finalized proofs ↗" });
  const verified = page.locator(".risk-verified");
  const rechecks: Request[] = [];
  page.on("request", request => {
    if (request.headers().rsc === "1" && new URL(request.url()).pathname === "/compare/world") rechecks.push(request);
  });

  // The first recovery lets the replay cache record the Polygon replies. The second failure comes after that, so it also
  // shows that a simulated outage takes effect ahead of that cache.
  for (const failure of ["503", "error"]) {
    await writeFile(mode, `polygon-all-${failure}`);
    await page.goto(`${base}/compare/world?${archived}`);
    await expect(status).toHaveText("Awaiting proof");
    await expect(alert).toHaveText("Polygon evidence is temporarily unavailable from the public RPC endpoints.");
    await expect(world.locator(".proof-confirmed")).toHaveText("Recorded payout ratios · Up 0% · Down 100%");
    await expect(polymarket.locator(".proof-confirmed")).toHaveCount(0);
    await expect(sentence).toHaveCount(0);
    await expect(payouts.locator("dd")).toHaveText(["Would pay out", "Payout proof unavailable"]);
    // The share control is a link until the page runs its scripts. The two buttons below need those scripts.
    await expect(strip.getByRole("button", { name: "Copy market link" })).toBeVisible();
    await page.getByRole("button", { name: "Try example amounts" }).click();
    await expect(page.locator(".risk-scenarios tbody tr")).toHaveCount(4);
    await expect(verified).toHaveCount(0);

    await rm(mode);
    rechecks.length = 0;
    await refresh.click();
    await expect(status).toHaveText("Payouts verified");
    await expect(sentence).toHaveText("World settled DOWN and Polymarket settled DOWN.");
    await expect(polymarket.locator(".proof-confirmed")).toHaveText("Recorded payout ratios · DOWN 100%");
    await expect(alert).toHaveCount(0);
    await expect(refresh).toHaveCount(0);
    await expect(payouts.locator("dd")).toHaveText(["Would pay out", "Would pay $0"]);
    await expect(verified).toContainText("World only");
    // One check, of the same pinned records. Next adds its own _rsc parameter to the request.
    expect(rechecks.map(request => {
      const params = new URL(request.url()).searchParams;
      params.delete("_rsc");
      return params.toString();
    })).toEqual([archived.toString()]);
  }
});

test("verifies the live link through Solana reserves while the primary RPC fails", async ({ page, outageServer }) => {
  const { base, mode, calls } = outageServer;
  const strip = page.getByRole("region", { name: "Matched UTC window" });
  const world = page.getByRole("region", { name: "World", exact: true });
  const polymarket = page.getByRole("region", { name: "Polymarket", exact: true });

  for (const failure of ["503", "429", "error", "silent", "archive"]) {
    await writeFile(mode, `solana-primary-${failure}`);
    await rm(calls, { force: true });
    await page.goto(`${base}/compare/world?${live}`);
    await expect(strip.getByRole("status")).toHaveText("Payouts verified");
    await expect(strip.locator(".outcome-sentence")).toHaveText("World settled DOWN and Polymarket settled DOWN.");
    await expect(world.locator(".proof-confirmed")).toHaveText("Recorded payout ratios · Up 0% · Down 100%");
    await expect(polymarket.locator(".proof-confirmed")).toHaveText("Recorded payout ratios · DOWN 100%");
    await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
    // Each failed read tries the reserve once. The archive is used when the reserve has no copy of an old record.
    const asked = (await readFile(calls, "utf8")).split("\n");
    const count = (host: string, method: string, outcome: string) =>
      asked.filter(line => line === `${host} ${method} ${outcome}`).length;
    for (const method of ["getTransaction", "getSignaturesForAddress"]) {
      expect(count(primary, method, failure)).toBeGreaterThan(0);
      expect(count(primary, method, failure)).toBe(count(reserve, method, "healthy"));
      expect(count(archive, method, "healthy")).toBe(failure === "archive" ? count(reserve, method, "healthy") : 0);
    }
  }
});

test("shows an error page without the comparison while every Solana RPC is down", async ({ page, outageServer }) => {
  const { base, mode } = outageServer;

  // A 429 would add its retry hint to the alert.
  for (const failure of ["503", "error", "silent"]) {
    await writeFile(mode, `solana-all-${failure}`);
    await page.goto(`${base}/compare/world?${archived}`);
    await expect(page.getByRole("main").getByRole("alert"))
      .toHaveText("Solana evidence is temporarily unavailable from the public RPC endpoints.");
    await expect(page.getByRole("region", { name: "Matched UTC window" })).toHaveCount(0);
    await expect(page.getByText("Payouts verified")).toHaveCount(0);
    await expect(page.locator(".risk-verified")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try example amounts" })).toHaveCount(0);
  }
});

// A link may pin all three records (the archived card) or one of them (a reader who kept the World settlement alone).
const settlementOnly = new URLSearchParams(live);
settlementOnly.set("settlement", card.link["settlement"]);

for (const [pinned, link] of [["the three pinned records", archived], ["a settlement pinned on its own", settlementOnly]] as const) {
  test(`keeps ${pinned} when the page's own refresh is submitted without JavaScript`, async ({ browser, outageServer }) => {
    const { base, mode } = outageServer;
    await writeFile(mode, "polygon-all-503");
    // Without scripts the refresh is a plain form, and nothing else can change the page: the mark below shows that the
    // form was submitted. It must ask for the same card, not for the live link.
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    const status = page.getByRole("region", { name: "Matched UTC window" }).getByRole("status");
    await page.goto(`${base}/compare/world?${link}`);
    await expect(status).toHaveText("Awaiting proof");
    await rm(mode);
    await page.getByRole("button", { name: "Refresh finalized proofs ↗" }).click();
    await expect(status).toHaveText("Payouts verified");
    expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual(Object.fromEntries(link));
    await context.close();
  });
}
