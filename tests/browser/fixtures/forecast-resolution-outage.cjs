const { existsSync } = require("node:fs");

const fetchFromNetwork = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const { hostname, pathname } = new URL(input.url ?? input);
  if (hostname === "data-api.polymarket.com" && pathname === "/v2/resolutions" &&
      existsSync(process.env.AFTLINE_RESOLUTION_OUTAGE_FILE)) {
    throw new TypeError("Simulated Polygon resolution index outage");
  }
  return fetchFromNetwork(input, options);
};
