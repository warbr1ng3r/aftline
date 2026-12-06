// Preloaded after finalized-read-replay.cjs, so that a simulated failure takes effect before the replay cache answers.
// The file named by AFTLINE_WORLD_OUTAGE_FILE holds which endpoints fail and how, as "<network>-<all|primary>-<failure>":
// the primary is api.mainnet-beta.solana.com for Solana and polygon.drpc.org for Polygon. A failed read answers "503",
// answers "429" with a Retry-After of 10 seconds, drops the connection ("error"), or stays "silent" until the application's
// own abort signal fires. A missing file leaves every endpoint healthy and reading the real chain. Every chain call,
// healthy ones too, is appended to <file>.calls as "host method failure", or "host method healthy".
const { appendFileSync, existsSync, readFileSync } = require("node:fs");

const modeFile = process.env.AFTLINE_WORLD_OUTAGE_FILE;
if (!modeFile) throw new Error("AFTLINE_WORLD_OUTAGE_FILE is required");
const networks = {
  solana: ["api.mainnet-beta.solana.com", "solana-rpc.publicnode.com", "api.mainnet.solana.com"],
  polygon: ["polygon.drpc.org", "polygon-bor-rpc.publicnode.com", "tenderly.rpc.polygon.community"],
};
const fetchFromNetwork = globalThis.fetch;

globalThis.fetch = async (input, options) => {
  const { hostname } = new URL(input.url ?? input);
  const network = Object.keys(networks).find(name => networks[name].includes(hostname));
  if (!network) return fetchFromNetwork(input, options);
  let method;
  try { method = JSON.parse(options?.body).method; } catch { method = undefined; }
  const [failed, scope, failure] = existsSync(modeFile) ? readFileSync(modeFile, "utf8").trim().split("-") : [];
  const simulated = failed === network && (scope === "all" || hostname === networks[network][0]) ? failure : undefined;
  // Every chain call is logged, healthy ones too, so that a test can tell which endpoint the application asked.
  appendFileSync(`${modeFile}.calls`, `${hostname} ${method ?? "GET"} ${simulated ?? "healthy"}\n`);
  if (!simulated) return fetchFromNetwork(input, options);
  if (simulated === "503") return new Response(null, { status: 503 });
  if (simulated === "429") return new Response(null, { status: 429, headers: { "Retry-After": "10" } });
  if (simulated === "silent") {
    const signal = options?.signal;
    signal?.throwIfAborted();
    // The request settles only when the application's own abort signal fires, as with an endpoint that drops a request.
    return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }
  throw new TypeError("Simulated chain RPC outage");
};
