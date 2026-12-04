const { readFileSync } = require("node:fs");

const fetchFromNetwork = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const { hostname } = new URL(input.url ?? input);
  const mode = readFileSync(process.env.AFTLINE_RECEIPT_OUTAGE_FILE, "utf8");
  if (mode === "source" && hostname === "api.exchange.coinbase.com") throw new TypeError("Simulated source outage");
  if (mode === "pending" && hostname === "api.devnet.solana.com" && typeof options?.body === "string") {
    const { method, id } = JSON.parse(options.body);
    if (method === "getTransaction") return Response.json({ jsonrpc: "2.0", id, result: null });
    if (method === "getSignatureStatuses") {
      return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: [null] } });
    }
  }
  return fetchFromNetwork(input, options);
};
