const { readFileSync } = require("node:fs");
const archivedReceipt = require("../../fixtures/coinbase-finalized-no.json");
const archivedAudit = require("../../fixtures/market-audit.json");

const archived = [...archivedReceipt, ...archivedAudit];
const fetchFromNetwork = globalThis.fetch;

globalThis.fetch = async (input, options) => {
  const mode = readFileSync(process.env.AFTLINE_AUDIT_OUTAGE_FILE, "utf8");
  const { hostname, href } = new URL(input.url ?? input);
  if (hostname === "api.exchange.coinbase.com") {
    if (mode === "source") throw new TypeError("Simulated source outage");
    if (mode === "source-throttled" || mode === "both-throttled") {
      return new Response(null, { status: 429, headers: { "Retry-After": "42" } });
    }
    const recorded = archived.find(entry => entry.url === href);
    if (!recorded) throw new Error("Unexpected Coinbase candle request");
    return Response.json(recorded.result);
  }
  if (hostname === "api.devnet.solana.com" && typeof options?.body === "string") {
    const { method, id, params = [] } = JSON.parse(options.body);
    if (method === "getSignaturesForAddress") {
      if (mode === "history") throw new TypeError("Simulated transaction history outage");
      if (mode === "history-throttled" || mode === "both-throttled") {
        return new Response(null, { status: 503, headers: { "Retry-After": "61" } });
      }
      if (mode === "empty") return Response.json({ jsonrpc: "2.0", id, result: [] });
    }
    if (method === "getTransaction" && mode === "transaction-throttled") {
      return new Response(null, { status: 429, headers: { "Retry-After": "47" } });
    }
    const recorded = archived.find(entry => entry.method === method && (method === "getMultipleAccounts"
      ? JSON.stringify(entry.params[0]) === JSON.stringify(params[0])
      : JSON.stringify(entry.params) === JSON.stringify(params)));
    if (!recorded) throw new Error(`Unexpected Solana audit request: ${method}`);

    let result = recorded.result;
    if (method === "getMultipleAccounts") {
      if (mode === "account") throw new TypeError("Simulated market account outage");
      if (mode === "throttled") return new Response(null, { status: 429, headers: { "Retry-After": "12" } });
      if (mode === "missing") result = { ...result, value: [null, result.value[1]] };
      if (mode === "wrong-owner") {
        result = { ...result, value: [{ ...result.value[0], owner: "11111111111111111111111111111111" }, result.value[1]] };
      }
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  }
  return fetchFromNetwork(input, options);
};
