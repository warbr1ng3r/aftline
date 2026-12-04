import assert from "node:assert/strict";
import { test } from "node:test";
import { SolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR } from "@solana/kit";
import { GET as creationStatus } from "../app/api/markets/create/route";
import { fetchCandle } from "../lib/coinbase";
import { devnetReader, DEVNET_GENESIS, getDevnetRpc } from "../lib/devnet";
import { responseError } from "../lib/http";
import {
  calculateOutcome,
  evidenceDigest,
  evidenceMemo,
  fetchEvidence,
  makeRuleName,
  observationLabel,
  parseRule,
  readBlockEvidence,
  readEvidenceMemo,
  type SlotRule,
} from "../lib/evidence";

const endTime = 1_796_184_300;
const hash = "EfJvt1kgECbWKJJaLeQTM6S5q43tzkvaHnasVUdcDQQp";
const produced = parseRule("SD2 SLOT 1042 PRODUCED", endTime) as SlotRule;
const txCount = parseRule("SD2 SLOT 1042 TX >= 10", endTime) as SlotRule;

test("parses an exact rule committed by the market using the two supported comparisons", () => {
  assert.deepEqual(produced, {
    source: "Solana devnet", kind: "block-produced", targetSlot: "1042", endsAt: endTime,
  });
  assert.equal(makeRuleName(1042n, "transactions", "10", endTime), "SD2 SLOT 1042 TX >= 10");
  assert.equal(parseRule("SD2 SLOT 1042 PRODUCED\n", endTime), null);
  assert.equal(parseRule("SD2 SLOT 1042 TX >= 0", endTime), null);
  assert.equal(parseRule("Will a block be finalized?", endTime), null);
  assert.throws(() => makeRuleName(1042n, "price", undefined, endTime));
});

test("interprets an existing slot and a skipped slot from finalized ancestry", () => {
  const block = readBlockEvidence(["1042", "1041", hash, null], produced);
  assert.equal(calculateOutcome(produced, block), "YES");
  assert.equal(observationLabel(produced, block), "Block produced");
  const skipped = readBlockEvidence(["1043", "1041", hash, null], produced);
  assert.equal(calculateOutcome(produced, skipped), "NO");
  assert.equal(observationLabel(produced, skipped), "Slot skipped");
  assert.throws(() => readBlockEvidence(["1043", "1042", hash, null], produced), /cannot prove/);
  assert.throws(() => readBlockEvidence(["1041", "1040", hash, null], produced), /cannot prove/);
});

test("counts all transaction signatures in the target block and preserves the exact cutoff", () => {
  const toEvidence = (count: number) => readBlockEvidence(["1042", "1041", hash, count], txCount);
  assert.equal(calculateOutcome(txCount, toEvidence(10)), "YES");
  assert.equal(calculateOutcome(txCount, toEvidence(9)), "NO");
  assert.throws(() => readBlockEvidence(["1042", "1041", hash, null], txCount), /transaction count/);
  assert.throws(() => readBlockEvidence(["1043", "1041", hash, 10], txCount), /transaction count/);
  assert.equal(calculateOutcome(txCount, readBlockEvidence(["1043", "1041", hash, null], txCount)), "NO");
});

test("round-trips the exact canonical memo and prevents malformed witnesses", () => {
  const evidence = readBlockEvidence(["1042", "1041", hash, 12], txCount);
  assert.deepEqual(readEvidenceMemo(evidenceMemo(evidence), txCount), evidence);
  assert.match(evidenceDigest(evidence), /^[a-f0-9]{64}$/);
  assert.throws(() => readEvidenceMemo(evidenceMemo(evidence).replace('"1042"', '"01042"'), txCount));
  assert.throws(() => readEvidenceMemo(evidenceMemo(evidence).replace('[', '[ '), txCount));
  assert.throws(() => readEvidenceMemo(evidenceMemo(evidence).replace(hash, "0".repeat(32)), txCount));
  assert.throws(() => readEvidenceMemo(evidenceMemo(evidence).replace(hash, "1".repeat(44)), txCount));
  assert.throws(() => readEvidenceMemo(evidenceMemo(evidence), produced));
});

test("requires a parent at the trading cutoff and a pre-cutoff ancestor for new Solana rules", () => {
  const rule = parseRule("SD3 FROM 1020 TX >= 10", endTime)!;
  const proof = {
    witnessSlot: "1044", parentSlot: "1042", blockhash: hash, transactionCount: 10,
    previousTime: endTime - 1, parentTime: endTime, blockTime: endTime + 1,
  };
  assert.deepEqual(readEvidenceMemo(evidenceMemo(proof), rule), proof);
  assert.equal(calculateOutcome(rule, proof), "YES");
  assert.throws(() => readEvidenceMemo(evidenceMemo({ ...proof, parentTime: endTime - 1 }), rule));
  assert.throws(() => readEvidenceMemo(evidenceMemo({ ...proof, previousTime: endTime }), rule));
});

test("preserves retry hints during the initial devnet network check", async t => {
  let attempt = 0;
  const fetch = t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const { id, method } = JSON.parse(String(init?.body));
    assert.equal(method, "getGenesisHash");
    attempt += 1;
    if (attempt === 1) return new Response(null, { status: 429, headers: { "Retry-After": "45" } });
    return Response.json({ jsonrpc: "2.0", id, result: attempt === 2 ? hash : DEVNET_GENESIS });
  });

  const responses = await Promise.all([getDevnetRpc().catch(responseError), getDevnetRpc().catch(responseError)]);
  for (const response of responses) {
    assert.ok(response instanceof Response);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), "45");
    assert.match((await response.json()).error, /Try again in 45 seconds/);
  }
  assert.equal(fetch.mock.callCount(), 1);
  await assert.rejects(getDevnetRpc(), /requires a Solana devnet endpoint/);
  const verifiedRpc = await getDevnetRpc();
  assert.equal(await getDevnetRpc(), verifiedRpc);
  assert.equal(fetch.mock.callCount(), 3);
});

test("rechecks the finalized block before returning cached closing evidence", async t => {
  const rule = parseRule("SD3 FROM 1020 TX >= 10", endTime)!;
  let available = true;
  let searches = 0;
  let blockReads = 0;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    const slot = params?.[0];
    let result: unknown;
    switch (method) {
      case "getGenesisHash": result = DEVNET_GENESIS; break;
      case "getSlot": searches += 1; result = 1045; break;
      case "getBlockTime": result = endTime + (slot < 1042 ? -1 : slot === 1042 ? 0 : 1); break;
      case "getBlocksWithLimit": result = [slot === 1043 ? 1044 : slot]; break;
      case "getBlock":
        blockReads += 1;
        result = available ? {
          blockhash: hash,
          previousBlockhash: hash,
          parentSlot: slot === 1044 ? 1042 : 1041,
          blockTime: slot === 1044 ? endTime + 1 : endTime,
          signatures: [],
        } : null;
        break;
      default: assert.fail(`Unexpected RPC method: ${method}`);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const [first, concurrent] = await Promise.all([fetchEvidence(rule), fetchEvidence(rule)]);
  assert.deepEqual(concurrent, first);
  available = false;
  await assert.rejects(fetchEvidence(rule), /finalized closing block is temporarily unavailable/);
  available = true;
  assert.deepEqual(await fetchEvidence(rule), first);
  assert.equal(searches, 1);
  assert.equal(blockReads, 4);
});

test("keeps retries within the devnet read budget and exposes maintenance backoff", async t => {
  t.mock.method(Date, "now", () => endTime * 1_000);
  const unavailable = (statusCode: number, retryAfter?: string) => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    headers: new Headers(retryAfter === undefined ? undefined : { "Retry-After": retryAfter }),
    message: "Upstream request failed", statusCode,
  });
  for (const status of [429, 503]) {
    let attempts = 0;
    const read = devnetReader();
    const retryAfter = status === 429 ? "45" : new Date((endTime + 45) * 1_000).toUTCString();
    const response = await read({ async send() {
      attempts += 1;
      throw unavailable(status, retryAfter);
    } }).catch(responseError);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), "45");
    assert.match((await response.json()).error, /Try again in 45 seconds/);
    assert.equal(attempts, 1);

    assert.equal(await read({ async send() {
      attempts += 1;
      if (attempts === 2) throw unavailable(status, "0");
      return "fresh evidence";
    } }), "fresh evidence");
    assert.equal(attempts, 3);
  }

  const nonHttpDate = new Date((endTime + 45) * 1_000).toISOString();
  let attempts = 0;
  const throttled = await devnetReader(2_500)({ async send() {
    attempts += 1;
    throw unavailable(429, nonHttpDate);
  } }).catch(responseError);
  assert.equal(throttled.headers.get("Retry-After"), "1");
  assert.equal(attempts, 1);

  for (const header of [undefined, nonHttpDate]) {
    const untreated = unavailable(503, header);
    attempts = 0;
    await assert.rejects(devnetReader()({ async send() {
      attempts += 1;
      throw untreated;
    } }), error => error === untreated);
    assert.equal(attempts, 1);
  }
});

test("returns the devnet maintenance delay from creation status and reads the same signature on recovery", async t => {
  const signature = "4iusnTrRp9DPe3hkWYAQ99iuwgPnwKzYhi8mg6VUqVcoCj1P6SQ2p2BSqtdGxKdQaL892uDfHXX3w2FMjw5LT3oF";
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "getGenesisHash") return reply(DEVNET_GENESIS);
    assert.equal(method, "getSignatureStatuses");
    assert.deepEqual(params, [[signature], { searchTransactionHistory: true }]);
    attempts += 1;
    if (attempts === 1) return new Response(null, { status: 503, headers: { "Retry-After": "45" } });
    return reply({ context: { slot: 1 }, value: [{ slot: 1, confirmations: null, err: null,
      confirmationStatus: "finalized", status: { Ok: null } }] });
  });
  const read = () => creationStatus(new Request(`http://localhost/api/markets/create?signature=${signature}`));
  const pending = await read();
  assert.equal(pending.status, 503);
  assert.equal(pending.headers.get("Retry-After"), "45");
  assert.match((await pending.json()).error, /Try again in 45 seconds/);
  assert.equal(attempts, 1);
  const recovered = await read();
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { status: "finalized" });
  assert.equal(attempts, 2);
});

test("commits an exact Coinbase minute and compares prices at full decimal precision", () => {
  const rule = parseRule("SD3 CB SOL-USD > 99.12345678", endTime - 9)!;
  const evidence = readEvidenceMemo(evidenceMemo({ candleStart: endTime, close: "99.12345679" }), rule);
  assert.equal(calculateOutcome(rule, evidence), "YES");
  assert.equal(calculateOutcome(rule, { candleStart: endTime, close: "99.12345678" }), "NO");
  assert.throws(() => readEvidenceMemo(evidenceMemo({ candleStart: endTime - 60, close: "100" }), rule));
  assert.equal(parseRule("SD3 CB DOGE-USD > 1", endTime), null);
});

test("waits for the complete Coinbase minute and uses only its exact candle", async t => {
  const candle = [endTime, 98, 102, 99, 101, 1000];
  const neighboring = [endTime - 60, 85, 100, 99, 87, 1000];
  const now = t.mock.method(Date, "now", () => (endTime + 59) * 1_000);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json([neighboring]));
  await assert.rejects(fetchCandle("SOL-USD", endTime), /Waiting for the first full/);
  assert.equal(fetch.mock.callCount(), 0);

  now.mock.mockImplementation(() => (endTime + 60) * 1_000);
  await assert.rejects(fetchCandle("SOL-USD", endTime), /a unique valid candle/);
  fetch.mock.mockImplementation(async () => Response.json([neighboring, candle]));
  assert.deepEqual(await fetchCandle("SOL-USD", endTime), { candleStart: endTime, close: "101" });
});

test("uses only valid Coinbase Retry-After hints on throttled or unavailable candle reads", async t => {
  const now = (endTime + 60) * 1_000;
  t.mock.method(Date, "now", () => now);
  const fetch = t.mock.method(globalThis, "fetch");
  const retryDate = new Date(now + 12_000).toUTCString();
  const responses = [
    { status: 429, hint: "0", expected: "0" },
    { status: 429, hint: retryDate, expected: "12" },
    { status: 429, hint: "Wednesday, 02-Dec-26 04:06:12 GMT", expected: "12" },
    { status: 429, hint: "Wed Dec  2 04:06:12 2026", expected: "12" },
    { status: 429, hint: undefined, expected: null },
    { status: 429, hint: "-1", expected: null },
    { status: 429, hint: "2026-12-02T04:06:12.000Z", expected: null },
    { status: 429, hint: "9007199254740992", expected: null },
    { status: 503, hint: "45", expected: "45" },
    { status: 503, hint: retryDate, expected: "12" },
    { status: 503, hint: undefined, expected: null },
    { status: 503, hint: "-1", expected: null },
    { status: 502, hint: "45", expected: null },
  ];
  for (const { status, hint, expected } of responses) {
    fetch.mock.mockImplementation(async () => new Response(null, {
      status, headers: hint === undefined ? undefined : { "Retry-After": hint },
    }));
    const response = await fetchCandle("SOL-USD", endTime).catch(responseError);
    assert.ok(response instanceof Response);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), expected, `Upstream ${status} with hint ${hint}`);
    if (expected === null) {
      assert.deepEqual(await response.json(), { error: "Coinbase candle data is temporarily unavailable." });
    }
  }
  assert.equal(fetch.mock.callCount(), responses.length);
});
