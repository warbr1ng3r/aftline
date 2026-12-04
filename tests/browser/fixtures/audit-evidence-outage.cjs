const { readFileSync } = require("node:fs");

const sourceMethods = new Set(["getBlock", "getBlockTime", "getBlocksWithLimit", "getSlot"]);
const fetchFromNetwork = globalThis.fetch;

globalThis.fetch = async (input, options) => {
  const mode = readFileSync(process.env.AFTLINE_AUDIT_OUTAGE_FILE, "utf8");
  const { hostname } = new URL(input.url ?? input);
  if (hostname === "api.devnet.solana.com" && typeof options?.body === "string") {
    const { method, id } = JSON.parse(options.body);
    if (mode === "source" && sourceMethods.has(method)) throw new TypeError("Simulated source outage");
    if (method === "getSignaturesForAddress") {
      if (mode === "history") throw new TypeError("Simulated transaction history outage");
      if (mode === "empty") return Response.json({ jsonrpc: "2.0", id, result: [] });
    }
  }
  if (mode === "source" && hostname === "api.exchange.coinbase.com") throw new TypeError("Simulated source outage");
  return fetchFromNetwork(input, options);
};
