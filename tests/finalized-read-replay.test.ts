import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const preload = fileURLToPath(new URL("../tests/browser/fixtures/finalized-read-replay.cjs", import.meta.url));

type Reply = { id: string | number; status: number; retryAfter: string | null; text: string };
type Outcome = Record<string, Reply | Reply[]>;
type Counts = Record<string, { total: number; distinct: number; replayed: number; shared: number; live: number }>;

// Runs in a child process that loads the preload the way the default e2e server does. The local RPC answers from
// the first parameter of each read, so every case has its own server-side behaviour. Solana reads carry string ids
// and put the id last, Polygon reads carry numeric ids and put it first, like the public endpoints do.
const child = String.raw`
const http = require("node:http");
const { readFileSync } = require("node:fs");
const hits = new Map();
const server = http.createServer((request, response) => {
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => {
    const call = JSON.parse(body);
    const name = request.url + " " + call.method + " " + JSON.stringify(call.params);
    const count = (hits.get(name) ?? 0) + 1;
    hits.set(name, count);
    const [tag, first] = [call.params[0], count === 1];
    const [status = 200, payload, delay = 0, retryAfter] = {
      slow: [200, { result: { tag } }, 300],
      throttled: [first ? 429 : 200, first ? { error: { code: 429, message: "Too many requests for a specific RPC call" } }
        : { result: { tag } }, 0, first ? "10" : undefined],
      "rpc-error": [200, { error: { code: -32007, message: "Slot was skipped" } }],
      missing: [200, { result: null }],
      unavailable: [503, { error: { code: -32603, message: "Service unavailable" } }],
    }[tag] ?? [];
    const text = payload ? JSON.stringify({ jsonrpc: "2.0", id: call.id, ...payload })
      : '{"jsonrpc":"2.0","result":{"tag":' + JSON.stringify(tag) + ',"nested":{"id":"inner","text":"a \\"quoted\\" } brace and a slash \\\\"},"lamports":900719925474099312345},"id":'
        + JSON.stringify(call.id) + "}";
    setTimeout(() => {
      response.writeHead(status, { "content-type": "application/json", ...(retryAfter ? { "retry-after": retryAfter } : {}) });
      response.end(text);
    }, delay);
  });
});
let nextId = 1;
const post = async (method, params, provider = "primary") => {
  const id = method.startsWith("eth_") ? nextId++ : String(nextId++);
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/" + provider, {
    method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { id, status: response.status, retryAfter: response.headers.get("retry-after"), text: await response.text() };
};
const settled = ["settled", { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }];
const finalizedAccount = ["account", { commitment: "finalized", encoding: "base64" }];
const confirmed = ["confirmed", { commitment: "confirmed" }];
const scenarios = {
  async replay() {
    return {
      first: await post("getTransaction", settled), repeat: await post("getTransaction", settled),
      account: await post("getAccountInfo", finalizedAccount), accountRepeat: await post("getAccountInfo", finalizedAccount),
      receipt: await post("eth_getTransactionReceipt", ["0x1"]), receiptRepeat: await post("eth_getTransactionReceipt", ["0x1"]),
    };
  },
  async unrecorded() {
    return {
      throttled: [await post("getTransaction", ["throttled"]), await post("getTransaction", ["throttled"]), await post("getTransaction", ["throttled"])],
      rpcError: [await post("getTransaction", ["rpc-error"]), await post("getTransaction", ["rpc-error"])],
      missing: [await post("getTransaction", ["missing"]), await post("getTransaction", ["missing"])],
      unavailable: [await post("getTransaction", ["unavailable"]), await post("getTransaction", ["unavailable"])],
      confirmed: [await post("getTransaction", confirmed), await post("getTransaction", confirmed)],
      block: [await post("eth_getBlockByNumber", ["0x10", false]), await post("eth_getBlockByNumber", ["0x10", false])],
      otherReads: [await post("getTransaction", settled), await post("getTransaction", ["another"]), await post("getTransaction", settled),
        await post("getTransaction", settled, "reserve")],
    };
  },
  async shared() {
    return {
      slow: await Promise.all([post("getTransaction", ["slow"]), post("getTransaction", ["slow"])]),
      later: await post("getTransaction", ["slow"]),
      throttled: await Promise.all([post("getTransaction", ["throttled"]), post("getTransaction", ["throttled"])]),
      recovered: await post("getTransaction", ["throttled"]),
      receipt: await post("eth_getTransactionReceipt", ["0x9"]),
    };
  },
};
server.listen(0, "127.0.0.1", async () => {
  try {
    const outcome = await scenarios[process.argv[1]]();
    console.log(JSON.stringify({ hits: Object.fromEntries(hits), outcome,
      counts: JSON.parse(readFileSync(process.env.AFTLINE_E2E_RPC_COUNT_FILE, "utf8")) }));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
`;

async function run(t: TestContext, scenario: "replay" | "unrecorded" | "shared") {
  const directory = await mkdtemp(join(tmpdir(), "aftline-replay-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = spawn(process.execPath, ["--require", preload, "--eval", child, scenario], {
    env: { ...process.env, AFTLINE_E2E_RPC_COUNT_FILE: join(directory, "counts.json") },
  });
  let stdout = "";
  let stderr = "";
  server.stdout?.on("data", chunk => { stdout += chunk; });
  server.stderr?.on("data", chunk => { stderr += chunk; });
  const code = await new Promise<number | null>(resolve => server.on("close", resolve));
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout) as { hits: Record<string, number>; outcome: Outcome; counts: Counts };
}

const settled = ["settled", { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }];
const finalizedAccount = ["account", { commitment: "finalized", encoding: "base64" }];
const confirmed = ["confirmed", { commitment: "confirmed" }];
// The child names each read by provider, method and parameters.
const key = (method: string, params: unknown[], provider = "primary") => `/${provider} ${method} ${JSON.stringify(params)}`;
const body = (reply: Reply) => JSON.parse(reply.text) as {
  id: string | number; result: { tag?: string; nested?: { id: string; text: string } } | null; error?: { code: number };
};
const idMember = (reply: Reply) => `"id":${JSON.stringify(reply.id)}`;

test("the replay fixture answers an identical finalized read once, with the caller's own id and the exact bytes", async t => {
  const { hits, outcome } = await run(t, "replay");
  const replies = Object.fromEntries(Object.entries(outcome).map(([name, reply]) => [name, reply as Reply])) as Record<string, Reply>;
  assert.deepEqual([hits[key("getTransaction", settled)], hits[key("getAccountInfo", finalizedAccount)], hits[key("eth_getTransactionReceipt", ["0x1"])]],
    [1, 1, 1]);
  for (const [live, replayed] of [["first", "repeat"], ["account", "accountRepeat"], ["receipt", "receiptRepeat"]]) {
    assert.equal(replies[live].status, 200);
    // Each reply names the request that asked for it; apart from that id, the repeat is byte for byte the live reply.
    assert.ok(replies[live].text.includes(idMember(replies[live])));
    assert.ok(replies[replayed].text.includes(idMember(replies[replayed])));
    assert.equal(replies[replayed].text.replace(idMember(replies[replayed]), ""), replies[live].text.replace(idMember(replies[live]), ""));
  }
  assert.equal(body(replies.repeat).id, "2");
  assert.equal(body(replies.receiptRepeat).id, 6);
  // Only the top-level id changes: a nested member named id, braces and quotes inside strings, and digits that no
  // JavaScript number can hold all come back as they were sent.
  assert.deepEqual(body(replies.repeat).result?.nested, { id: "inner", text: 'a "quoted" } brace and a slash \\' });
  assert.ok(replies.repeat.text.includes('"lamports":900719925474099312345},"id":"2"'));
});

test("the replay fixture never records throttling, errors, missing results, lower commitments, or other reads", async t => {
  const { hits, outcome } = await run(t, "unrecorded");
  const statuses = Object.fromEntries(Object.entries(outcome).map(([name, replies]) => [name, (replies as Reply[]).map(reply => reply.status)]));
  assert.deepEqual(statuses, {
    throttled: [429, 200, 200], rpcError: [200, 200], missing: [200, 200], unavailable: [503, 503],
    confirmed: [200, 200], block: [200, 200], otherReads: [200, 200, 200, 200],
  });
  assert.equal(hits[key("getTransaction", ["throttled"])], 2, "the 429 is not an answer; the success after it is");
  assert.equal(hits[key("getTransaction", ["rpc-error"])], 2);
  assert.equal(hits[key("getTransaction", ["missing"])], 2);
  assert.equal(hits[key("getTransaction", ["unavailable"])], 2);
  assert.equal(hits[key("getTransaction", confirmed)], 2);
  assert.equal(hits[key("eth_getBlockByNumber", ["0x10", false])], 2);
  assert.equal(hits[key("getTransaction", settled)], 1);
  assert.equal(hits[key("getTransaction", ["another"])], 1, "another transaction is another read");
  assert.equal(hits[key("getTransaction", settled, "reserve")], 1, "another provider is another read");
  const throttled = (outcome.throttled as Reply[])[0];
  assert.equal(throttled.retryAfter, "10");
  assert.equal(body(throttled).error?.code, 429);
  assert.deepEqual((outcome.missing as Reply[]).map(reply => body(reply).result), [null, null]);
});

test("the replay fixture shares a running read, repeats a failed one live, and counts what it did", async t => {
  const { hits, outcome, counts } = await run(t, "shared");
  assert.equal(hits[key("getTransaction", ["slow"])], 1);
  assert.deepEqual((outcome.slow as Reply[]).map(reply => [body(reply).id, body(reply).result?.tag]), [["1", "slow"], ["2", "slow"]]);
  assert.equal(body(outcome.later as Reply).id, "3");
  assert.deepEqual((outcome.throttled as Reply[]).map(reply => reply.status), [429, 200], "a failed first read is not shared");
  assert.equal(hits[key("getTransaction", ["throttled"])], 2);
  assert.equal(body(outcome.recovered as Reply).id, "6");
  assert.deepEqual(counts, {
    "127.0.0.1 eth_getTransactionReceipt": { total: 1, distinct: 1, replayed: 0, shared: 0, live: 1 },
    "127.0.0.1 getTransaction": { total: 6, distinct: 2, replayed: 2, shared: 1, live: 3 },
  });
});
