// Preloaded after finalized-read-replay.cjs, so that a simulated failure takes effect before the replay cache answers.
// The file named by AFTLINE_WORLD_OUTAGE_FILE holds which endpoints fail and how, as "<network>-<all|primary>-<failure>":
// the primary is api.mainnet-beta.solana.com for Solana and polygon.drpc.org for Polygon. A failed read answers "503",
// answers "429" with a Retry-After of 10 seconds, drops the connection ("error"), or stays "silent" until the application's
// own abort signal fires. A missing file leaves every endpoint healthy and reading the real chain. Every chain call,
// healthy ones too, is appended to <file>.calls as "host method failure", or "host method healthy".
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const world = require("../../fixtures/world-adversarial-1445.json");
const worldTransactions = new Map([world.creation, world.settlement, world.later]
  .map(tx => [tx.transaction.signatures[0], tx]));
const worldHistory = world.history.filter(row => worldTransactions.has(row.signature));

const modeFile = process.env.AFTLINE_WORLD_OUTAGE_FILE;
if (!modeFile) throw new Error("AFTLINE_WORLD_OUTAGE_FILE is required");
const clockFile = `${modeFile}.clock`;
const systemTime = Date.now;
Date.now = () => existsSync(clockFile) ? Number(readFileSync(clockFile, "utf8")) : systemTime();
const networks = {
  solana: ["api.mainnet-beta.solana.com", "solana-rpc.publicnode.com", "api.mainnet.solana.com"],
  polygon: ["polygon.drpc.org", "polygon-bor-rpc.publicnode.com", "tenderly.rpc.polygon.community"],
};
const fetchFromNetwork = globalThis.fetch;

globalThis.fetch = async (input, options) => {
  const { hostname } = new URL(input.url ?? input);
  const network = Object.keys(networks).find(name => networks[name].includes(hostname));
  if (!network) return fetchFromNetwork(input, options);
  let call;
  try { call = JSON.parse(options?.body); } catch { call = undefined; }
  const { method, params, id } = call ?? {};
  const [failed, scope, failure] = existsSync(modeFile) ? readFileSync(modeFile, "utf8").trim().split("-") : [];
  const simulated = failed === network && (scope === "all" || hostname === networks[network][0]) ? failure : undefined;
  // Every chain call is logged, healthy ones too, so that a test can tell which endpoint the application asked.
  appendFileSync(`${modeFile}.calls`, `${hostname} ${method ?? "GET"} ${simulated ?? "healthy"}\n`);
  if (!simulated) {
    // Test the fallback order using recorded finalized answers. The public reserve can drop older records.
    if (failed === "solana" && scope === "primary" && network === "solana") {
      const missing = failure === "archive" && hostname === networks.solana[1];
      if (method === "getSignaturesForAddress" && params[0] === world.market) {
        return Response.json({ jsonrpc: "2.0", id, result: missing ? [] : worldHistory });
      }
      if (method === "getTransaction" && worldTransactions.has(params[0])) {
        return Response.json({ jsonrpc: "2.0", id, result: missing ? null : worldTransactions.get(params[0]) });
      }
    }
    return fetchFromNetwork(input, options);
  }
  if (simulated === "503" || simulated === "archive") return new Response(null, { status: 503 });
  if (simulated === "429") return new Response(null, { status: 429, headers: { "Retry-After": "10" } });
  if (simulated === "silent") {
    const signal = options?.signal;
    signal?.throwIfAborted();
    // The request settles only when the application's own abort signal fires, as with an endpoint that drops a request.
    return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }
  throw new TypeError("Simulated chain RPC outage");
};
