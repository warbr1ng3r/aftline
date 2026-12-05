import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

const baseURL = process.env.SETTLEMENT_E2E_URL ?? "http://127.0.0.1:3167";

// Every server of a run, the default one and each one a spec starts, reads a live finalized chain record once.
// A NODE_OPTIONS preload runs before a spec's own --require fixture, so that fixture stays the outer fetch wrapper
// and its simulated outages still take effect. Playwright loads this file again in every worker process, so only the
// first load, whose environment the workers inherit, creates the shared directory and its cleanup. Node splits
// NODE_OPTIONS at spaces, so the path stays quoted for a checkout under a directory with a space in its name.
if (!process.env.SETTLEMENT_E2E_URL && !process.env.AFTLINE_E2E_RPC_REPLAY_DIR) {
  const replay = mkdtempSync(join(tmpdir(), "aftline-e2e-replay-"));
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --require="${join(import.meta.dirname, "tests/browser/fixtures/finalized-read-replay.cjs")}"`.trim();
  process.env.AFTLINE_E2E_RPC_REPLAY_DIR = replay;
  process.on("exit", () => rmSync(replay, { recursive: true, force: true }));
}

export default defineConfig({
  testDir: "./tests/browser",
  timeout: 100_000,
  expect: { timeout: 18_000 },
  workers: 1,
  use: {
    baseURL,
    browserName: "chromium",
    trace: "retain-on-failure",
  },
  webServer: process.env.SETTLEMENT_E2E_URL ? undefined : {
    command: `"${process.execPath}" node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3167`,
    url: baseURL,
    reuseExistingServer: false,
  },
});
