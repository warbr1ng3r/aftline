const { appendFileSync, existsSync, readFileSync } = require("node:fs");

const outageFile = process.env.AFTLINE_TEST_OUTAGE_FILE;
const polygonHosts = ["polygon.drpc.org", "polygon-bor-rpc.publicnode.com"];
const rpcHosts = new Set([
  "api.mainnet-beta.solana.com",
  "api.mainnet.solana.com",
  "solana-rpc.publicnode.com",
  ...polygonHosts,
]);
const catalogHosts = new Set(["gamma-api.polymarket.com", "data-api.polymarket.com", "lite-api.jup.ag"]);
const discoveryMethods = new Set(["getProgramAccounts", "getSignaturesForAddress", "eth_getLogs"]);

// Replay the minutes after the archived reference window closes.
const now = Date.now.bind(Date);
const shift = Date.parse("2026-12-03T16:30:01Z") - now();
Date.now = () => now() + shift;

const fetchFromNetwork = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const { hostname, pathname } = new URL(input.url ?? input);
  if (existsSync(outageFile) && rpcHosts.has(hostname)) {
    throw new TypeError("Simulated settlement RPC outage");
  }
  if (polygonHosts.includes(hostname) && existsSync(`${outageFile}.polygon`)) {
    throw new TypeError("Simulated Polygon settlement RPC outage");
  }
  if (existsSync(`${outageFile}.throttle`) && ["solana-rpc.publicnode.com", "api.mainnet-beta.solana.com"].includes(hostname) &&
      typeof options?.body === "string" && JSON.parse(options.body).method === "getTransaction") {
    return hostname === "solana-rpc.publicnode.com" ? new Response(null, { status: 503 })
      : new Response(null, { status: 429, headers: { "Retry-After": readFileSync(`${outageFile}.throttle`, "utf8") } });
  }
  if (existsSync(`${outageFile}.indexes`)) {
    if (catalogHosts.has(hostname)) {
      appendFileSync(`${outageFile}.lookups`, `${hostname}${pathname}\n`);
      throw new TypeError("Simulated market catalog outage");
    }
    const method = rpcHosts.has(hostname) && typeof options?.body === "string" ? JSON.parse(options.body).method : undefined;
    if (discoveryMethods.has(method)) {
      appendFileSync(`${outageFile}.lookups`, `${method}\n`);
      throw new TypeError("Simulated transaction discovery outage");
    }
  }
  return fetchFromNetwork(input, options);
};
