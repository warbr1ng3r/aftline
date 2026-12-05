import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test as browserTest } from "@playwright/test";
import capture from "../fixtures/forecast-receipt-concurrency.json" with { type: "json" };

// A public RPC that accepts a connection and never answers held each read for its whole timeout. The pinned catalog
// fixture answers every other provider from its captured records, so the page's time is that of one silent read:
// 2,538 ms with the hedge and 10,038 ms without, measured on 2026-12-05. The bound sits well clear of both.
const verifiedWithinMs = 6_000;

const test = browserTest.extend<{ pinnedServer: { base: string; silentReads: string } }>({
  pinnedServer: async ({ request }, use) => {
    const listener = createServer().listen(0, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("No local port available");
    listener.close();
    await once(listener, "close");

    const directory = await mkdtemp(join(tmpdir(), "aftline-silent-rpc-"));
    const mode = join(directory, "catalog-mode");
    const silentReads = join(directory, "silent-reads");
    await writeFile(mode, "captured-proof-healthy");
    await writeFile(silentReads, "");
    const base = `http://127.0.0.1:${address.port}`;
    const build = join(directory, ".next");
    await mkdir(build);
    for (const entry of await readdir(".next")) {
      if (entry !== "cache") await symlink(resolve(".next", entry), join(build, entry));
    }
    await symlink(resolve("node_modules"), join(directory, "node_modules"));
    await symlink(resolve("package.json"), join(directory, "package.json"));
    const server = spawn(process.execPath, [
      "--require", "./tests/browser/fixtures/pinned-catalog.cjs",
      "--require", "./tests/browser/fixtures/forecast-silent-rpc.cjs",
      "node_modules/next/dist/bin/next", "start", directory, "-H", "127.0.0.1", "-p", String(address.port),
    ], { env: { ...process.env, AFTLINE_TEST_PINNED_CATALOG_MODE_FILE: mode, AFTLINE_TEST_SILENT_RPC_FILE: silentReads },
      stdio: "inherit" });
    const closed = once(server, "close");
    try {
      await expect.poll(async () => (await request.get(`${base}/compare?live=1`, { maxRedirects: 0 })
        .catch(() => undefined))?.status()).toBe(307);
      await use({ base, silentReads });
    } finally {
      server.kill();
      await closed;
      await rm(directory, { recursive: true, force: true });
    }
  },
});

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated server for the silent RPC fixture");

test("verifies both pinned payouts while the first Solana RPC never answers a transaction read", async ({ page, pinnedServer }) => {
  const { base, silentReads } = pinnedServer;
  const json = new URL(capture.path, base);
  const link = new URL(`/compare${json.search}`, base);
  link.searchParams.set("side", "UP");
  const window = page.getByRole("region", { name: "Matched UTC window" });

  const started = Date.now();
  await page.goto(link.href);
  await expect(window).toContainText("06:30–06:45");
  await expect(window).toContainText("Payouts verified");
  await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
  const elapsed = Date.now() - started;
  // The fault was in effect: the first RPC was asked once and never answered, so the reserve's reply carried the page.
  expect(await readFile(silentReads, "utf8")).toBe("solana-rpc.publicnode.com getTransaction\n");
  expect(elapsed).toBeLessThan(verifiedWithinMs);
});
