const { existsSync } = require("node:fs");

const fetchFromNetwork = globalThis.fetch;
const polygonHosts = new Set(["polygon.drpc.org", "polygon-bor-rpc.publicnode.com"]);
globalThis.fetch = async (input, options) => {
  const { hostname, pathname } = new URL(input.url ?? input);
  if (existsSync(process.env.AFTLINE_RESOLUTION_OUTAGE_FILE)) {
    if (hostname === "data-api.polymarket.com" && pathname === "/v2/resolutions") {
      throw new TypeError("Simulated Polygon resolution index outage");
    }
    if (polygonHosts.has(hostname) && JSON.parse(String(options?.body)).method === "eth_getLogs") {
      throw new TypeError("Simulated Polygon log discovery outage");
    }
  }
  return fetchFromNetwork(input, options);
};
