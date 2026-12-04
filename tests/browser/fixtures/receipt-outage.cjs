const { readFileSync } = require("node:fs");
const recordedReceipt = require("../../fixtures/coinbase-finalized-no.json");

const fetchFromNetwork = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const { hostname, href } = new URL(input.url ?? input);
  const mode = readFileSync(process.env.AFTLINE_RECEIPT_OUTAGE_FILE, "utf8");
  if (hostname === "api.exchange.coinbase.com") {
    const recorded = recordedReceipt.find(entry => entry.url === href);
    if (!recorded) throw new Error("Unexpected Coinbase candle request");
    if (mode === "source") throw new TypeError("Simulated source outage");
    if (mode === "throttled") return new Response(null, { status: 429, headers: { "Retry-After": "10" } });
    const candles = mode === "conflict" ? recorded.result.map(row => row.toSpliced(4, 1, 72.06)) : recorded.result;
    return Response.json(candles);
  }
  if (hostname === "api.devnet.solana.com" && typeof options?.body === "string") {
    const { method, id, params = [] } = JSON.parse(options.body);
    if (mode === "pending") {
      if (method === "getTransaction") return Response.json({ jsonrpc: "2.0", id, result: null });
      if (method === "getSignatureStatuses") {
        return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: [null] } });
      }
    }
    const recorded = recordedReceipt.find(entry => entry.method === method && JSON.stringify(entry.params) === JSON.stringify(params));
    if (!recorded) throw new Error(`Unexpected Solana receipt request: ${method}`);
    return Response.json({ jsonrpc: "2.0", id, result: recorded.result });
  }
  return fetchFromNetwork(input, options);
};
