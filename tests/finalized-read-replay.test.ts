import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const preload = fileURLToPath(new URL("../tests/browser/fixtures/finalized-read-replay.cjs", import.meta.url));

type Scenario = "replay" | "unrecorded" | "shared" | "first" | "second" | "third" | "single";
type Reply = { id: string | number; status: number; retryAfter: string | null; text: string; thrown?: string };
type Outcome = Record<string, Reply | Reply[] | string[]>;
type Count = { total: number; distinct: number; replayed: number; shared: number; live: number };
type Run = { hits: Record<string, number>; outcome: Outcome; entries: string[]; counts: Record<string, Count> };

// Runs in a child process that loads the preload the way every server of a run does. The local RPC answers from the
// first parameter of each read, so every case has its own server-side behaviour. Solana reads carry string ids and
// put the id last, Polygon reads carry numeric ids and put it first, like the public endpoints do.
const child = String.raw`
const http = require("node:http");
const { existsSync, readFileSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
// A server whose fixture refused every read leaves no count file behind.
const countsFile = join(process.env.AFTLINE_E2E_RPC_COUNT_DIR, process.pid + ".json");
const replayDir = process.env.AFTLINE_E2E_RPC_REPLAY_DIR;
const entries = () => replayDir ? readdirSync(replayDir).sort() : [];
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
const throttled = ["throttled"];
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
      throttled: [await post("getTransaction", throttled), await post("getTransaction", throttled), await post("getTransaction", throttled)],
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
      throttled: await Promise.all([post("getTransaction", throttled), post("getTransaction", throttled)]),
      recovered: await post("getTransaction", throttled),
      receipt: await post("eth_getTransactionReceipt", ["0x9"]),
    };
  },
  // Three servers of one run, started one after another as the specs start them.
  async first() {
    const successful = await post("getTransaction", settled);
    const limited = await post("getTransaction", throttled);
    return { successful, limited, entriesWhileLimited: entries(), recovered: await post("getTransaction", throttled) };
  },
  async second() {
    return { shared: await post("getTransaction", settled), recovered: await post("getTransaction", throttled),
      unread: await post("getTransaction", ["another"]) };
  },
  async third() {
    return { shared: await post("getTransaction", settled), recovered: await post("getTransaction", throttled) };
  },
  // A server whose own fixture, loaded after the preload, may refuse the read before the preload sees it.
  async single() {
    return { read: await post("getTransaction", settled).catch(error => ({ thrown: error.message })) };
  },
};
server.listen(Number(process.env.AFTLINE_REPLAY_TEST_PORT) || 0, "127.0.0.1", async () => {
  try {
    const outcome = await scenarios[process.argv[1]]();
    console.log(JSON.stringify({ hits: Object.fromEntries(hits), outcome, entries: entries(),
      counts: existsSync(countsFile) ? JSON.parse(readFileSync(countsFile, "utf8")) : {} }));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
`;

async function run(t: TestContext, scenario: Scenario, runOf?: { replay: string; port: number },
  own?: { fixture: string; marker: string }): Promise<Run> {
  const directory = await mkdtemp(join(tmpdir(), "aftline-replay-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // A server of the run: without a shared directory the preload keeps its answers inside one process. A server with
  // a fixture of its own gets the preload first, the way playwright.config.ts hands it to every server of a run.
  const server = spawn(process.execPath, ["--require", own?.fixture ?? preload, "--eval", child, scenario], {
    env: { ...process.env, NODE_OPTIONS: own ? `--require="${preload}"` : process.env.NODE_OPTIONS,
      AFTLINE_OUTAGE_MARKER: own?.marker, AFTLINE_E2E_RPC_COUNT_DIR: join(directory, "counts"),
      AFTLINE_E2E_RPC_REPLAY_DIR: runOf?.replay, AFTLINE_REPLAY_TEST_PORT: String(runOf?.port ?? 0) },
  });
  let stdout = "";
  let stderr = "";
  server.stdout?.on("data", chunk => { stdout += chunk; });
  server.stderr?.on("data", chunk => { stderr += chunk; });
  const code = await new Promise<number | null>(resolve => server.on("close", resolve));
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout) as Run;
}

const settled = ["settled", { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }];
const finalizedAccount = ["account", { commitment: "finalized", encoding: "base64" }];
const confirmed = ["confirmed", { commitment: "confirmed" }];
const throttled = ["throttled"];
// The child names each read by provider, method and parameters.
const key = (method: string, params: unknown[], provider = "primary") => `/${provider} ${method} ${JSON.stringify(params)}`;
const body = (reply: Reply) => JSON.parse(reply.text) as {
  id: string | number; result: { tag?: string; nested?: { id: string; text: string } } | null; error?: { code: number };
};
const idMember = (reply: Reply) => `"id":${JSON.stringify(reply.id)}`;
const one = (outcome: Outcome, name: string) => outcome[name] as Reply;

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
  assert.equal(hits[key("getTransaction", throttled)], 2, "the 429 is not an answer; the success after it is");
  assert.equal(hits[key("getTransaction", ["rpc-error"])], 2);
  assert.equal(hits[key("getTransaction", ["missing"])], 2);
  assert.equal(hits[key("getTransaction", ["unavailable"])], 2);
  assert.equal(hits[key("getTransaction", confirmed)], 2);
  assert.equal(hits[key("eth_getBlockByNumber", ["0x10", false])], 2);
  assert.equal(hits[key("getTransaction", settled)], 1);
  assert.equal(hits[key("getTransaction", ["another"])], 1, "another transaction is another read");
  assert.equal(hits[key("getTransaction", settled, "reserve")], 1, "another provider is another read");
  const limited = (outcome.throttled as Reply[])[0];
  assert.equal(limited.retryAfter, "10");
  assert.equal(body(limited).error?.code, 429);
  assert.deepEqual((outcome.missing as Reply[]).map(reply => body(reply).result), [null, null]);
});

test("the replay fixture shares a running read, repeats a failed one live, and counts what it did", async t => {
  const { hits, outcome, counts } = await run(t, "shared");
  assert.equal(hits[key("getTransaction", ["slow"])], 1);
  assert.deepEqual((outcome.slow as Reply[]).map(reply => [body(reply).id, body(reply).result?.tag]), [["1", "slow"], ["2", "slow"]]);
  assert.equal(body(one(outcome, "later")).id, "3");
  assert.deepEqual((outcome.throttled as Reply[]).map(reply => reply.status), [429, 200], "a failed first read is not shared");
  assert.equal(hits[key("getTransaction", throttled)], 2);
  assert.equal(body(one(outcome, "recovered")).id, "6");
  assert.deepEqual(counts, {
    "127.0.0.1 eth_getTransactionReceipt": { total: 1, distinct: 1, replayed: 0, shared: 0, live: 1 },
    "127.0.0.1 getTransaction": { total: 6, distinct: 2, replayed: 2, shared: 1, live: 3 },
  });
});

test("the replay fixture answers the next server of the run from one shared directory, and only from a complete entry", async t => {
  const directory = await mkdtemp(join(tmpdir(), "aftline-replay-run-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const replay = join(directory, "shared");

  const servers = { replay, port: await unusedPort() };

  const first = await run(t, "first", servers);
  assert.equal(one(first.outcome, "successful").status, 200);
  assert.equal(one(first.outcome, "limited").status, 429);
  const whileLimited = first.outcome.entriesWhileLimited as string[];
  assert.equal(whileLimited.length, 1, "the throttled read has no entry until it succeeds");
  assert.equal(one(first.outcome, "recovered").status, 200);
  assert.equal(first.entries.length, 2, "... and one once it has succeeded");
  assert.ok(first.entries.every(entry => entry.endsWith(".json")), "no temporary file is left behind");
  assert.deepEqual(first.counts["127.0.0.1 getTransaction"], { total: 3, distinct: 2, replayed: 0, shared: 0, live: 3 });

  const second = await run(t, "second", servers);
  assert.deepEqual(["shared", "recovered", "unread"].map(name => [one(second.outcome, name).status, body(one(second.outcome, name)).id]),
    [[200, "1"], [200, "2"], [200, "3"]], "each reply names the request that asked for it");
  assert.deepEqual(second.hits, { [key("getTransaction", ["another"])]: 1 }, "a read the run already answered is not sent again");
  assert.deepEqual(second.counts["127.0.0.1 getTransaction"], { total: 3, distinct: 3, replayed: 2, shared: 0, live: 1 });
  assert.equal(second.entries.length, 3);

  const entry = await findEntry(replay, '"tag":"settled"');
  await writeFile(join(replay, entry), '{"text":"{"jsonrpc":"2.0","res');
  const third = await run(t, "third", servers);
  assert.deepEqual(third.hits, { [key("getTransaction", settled)]: 1 }, "a partial entry is no answer: the read goes live once more");
  assert.equal(body(one(third.outcome, "shared")).id, "1");
  assert.deepEqual(third.counts["127.0.0.1 getTransaction"], { total: 2, distinct: 2, replayed: 1, shared: 0, live: 1 });
  assert.equal(third.entries.length, 3);
  const saved = JSON.parse(await readFile(join(replay, entry), "utf8")) as { text: string };
  assert.equal(saved.text, one(third.outcome, "shared").text, "... and the entry is complete again");
});

test("the replay fixture sits under a server's own fixture when the suite loads it first", async t => {
  const directory = await mkdtemp(join(tmpdir(), "aftline-replay-run-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const servers = { replay: join(directory, "shared"), port: await unusedPort() };
  const marker = join(directory, "outage");
  const fixture = join(directory, "outage-fixture.cjs");
  await writeFile(fixture, [
    "const { existsSync } = require(\"node:fs\");",
    "const fromNetwork = globalThis.fetch;",
    "globalThis.fetch = async (input, options) => {",
    "  if (existsSync(process.env.AFTLINE_OUTAGE_MARKER)) throw new TypeError(\"Simulated outage\");",
    "  return fromNetwork(input, options);",
    "};",
    "",
  ].join("\n"));

  // An earlier server of the run has already read the transaction.
  assert.deepEqual((await run(t, "single", servers)).hits, { [key("getTransaction", settled)]: 1 });
  const recovered = await run(t, "single", servers, { fixture, marker });
  assert.equal(one(recovered.outcome, "read").status, 200);
  assert.deepEqual(recovered.hits, {}, "with its outage lifted, the fixture passes the read to the replay underneath");
  await writeFile(marker, "");
  const outage = await run(t, "single", servers, { fixture, marker });
  assert.equal(one(outage.outcome, "read").thrown, "Simulated outage");
  assert.deepEqual(outage.hits, {}, "with its outage on, the fixture refuses the read although an answer is recorded");
});

// The read is keyed by URL, so the servers of a run must all address the same port, as they do for a public host.
async function unusedPort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

async function findEntry(replay: string, marker: string) {
  for (const entry of await readdir(replay)) {
    if (!entry.endsWith(".json")) continue;
    const saved = JSON.parse(await readFile(join(replay, entry), "utf8")) as { text?: string };
    if (saved.text?.includes(marker)) return entry;
  }
  return assert.fail(`no entry contains ${marker}`);
}
