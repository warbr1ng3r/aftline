const { existsSync } = require("node:fs");

const outageFile = process.env.AFTLINE_TEST_OUTAGE_FILE;
const rpcHosts = new Set([
  "api.mainnet-beta.solana.com",
  "solana-rpc.publicnode.com",
  "polygon.drpc.org",
  "polygon-bor-rpc.publicnode.com",
]);

// Replay the minutes after the archived reference window closes.
const now = Date.now.bind(Date);
const shift = Date.parse("2026-12-03T16:30:01Z") - now();
Date.now = () => now() + shift;

const fetchFromNetwork = globalThis.fetch;
globalThis.fetch = (input, options) => {
  if (existsSync(outageFile) && rpcHosts.has(new URL(input.url ?? input).hostname)) {
    return Promise.reject(new TypeError("Simulated settlement RPC outage"));
  }
  return fetchFromNetwork(input, options);
};
