const assert = require("node:assert/strict");
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const fixture = require("../../fixtures/pyth-finalized-no.json");

const control = process.env.AFTLINE_PYTH_RECEIPT_MODE;
const signature = fixture.find(entry => entry.method === "getTransaction" && entry.params[1].encoding === "base64").params[0];
const configuration = fixture.find(entry => entry.method === "getMultipleAccounts").params[0][0];
const readMode = () => readFileSync(control, "utf8");
const marker = (mode, event) => `${control}.${mode}.${event}`;

// Observe an actual join before releasing the held read, for both the legacy and current result shape.
for (const name of ["settlementInFlightReceiptReads", "settlementInFlightReceiptResults"]) {
  const reads = new Map();
  reads.get = function(id) {
    const active = Map.prototype.get.call(this, id);
    if (active && id === signature) writeFileSync(marker(readMode(), "joined"), "");
    return active;
  };
  globalThis[name] = reads;
}

async function hold(mode) {
  appendFileSync(marker(mode, "held"), "1\n");
  const deadline = Date.now() + 5000;
  while (!existsSync(marker(mode, "joined")) && Date.now() < deadline) await delay(5);
  assert(existsSync(marker(mode, "joined")), "The second route did not join the shared receipt read");
}

globalThis.fetch = async (input, config) => {
  const url = new URL(input.url ?? input);
  assert.equal(url.hostname, "api.devnet.solana.com", "Unexpected external RPC");
  const { id, method, params = [] } = JSON.parse(String(config?.body));
  const saved = fixture.find(entry => entry.method === method && JSON.stringify(entry.params) === JSON.stringify(params));
  assert(saved, `Missing captured devnet response for ${method}`);
  const mode = readMode();
  const reply = result => Response.json({ jsonrpc: "2.0", id, result });
  if (mode.endsWith("-throttled") && method === "getSignaturesForAddress" && params[0] === configuration) {
    await hold(mode);
    return new Response(null, { status: 503, headers: { "Retry-After": "37" } });
  }
  if (mode === "conflict" && method === "getMultipleAccounts" && params[0][0] === configuration) {
    await hold(mode);
    const [config, price] = saved.result.value;
    return reply({ ...saved.result, value: [{ ...config, owner: "11111111111111111111111111111111" }, price] });
  }
  if (mode === "oracle-native" && method === "getMultipleAccounts" && params[0][0] === configuration) {
    return reply({ ...saved.result, value: [saved.result.value[0], null] });
  }
  if (method === "getTransaction" && params[0] === signature) {
    if (mode === "transport" || mode === "transport-native") {
      if (mode === "transport") await hold(mode);
      throw new TypeError("fetch failed");
    }
    appendFileSync(marker(mode, "settlement"), "1\n");
  }
  return reply(saved.result);
};
