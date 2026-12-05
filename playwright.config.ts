import { defineConfig } from "@playwright/test";

const baseURL = process.env.SETTLEMENT_E2E_URL ?? "http://127.0.0.1:3167";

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
    command: `"${process.execPath}" --require ./tests/browser/fixtures/finalized-read-replay.cjs ` +
      "node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3167",
    url: baseURL,
    reuseExistingServer: false,
  },
});
