import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import windows from "../app/evidence/btc-windows.json";
import { forecastExample as pair } from "../lib/forecast-market";
import { replayPolymarket } from "../lib/forecast-receipt";

const { reportTransaction, settlementTransaction, condition } = windows.find(window => window.opensAt === pair.opensAt)!.polymarket;
const polygonBinary = "0x1000008dd9001b968442c1000017eae6e0da00ba";
const polygonReporter = "0xc12ec12e0000326890ca5560def5eb5c22b16814";
const payoutTopic = "0xe560c1a2847d4cf2e66de11fe592605556989449f38cc3ab96e2e287daa68caa";
const reportTopic = "0xdc53ded0d26e27b31f5cf0e3d4c9c4bbf186d45abf6b5f88af0b1534bfbe677f";
const question = `0x${"f".repeat(64)}`;
const payoutBlock = 90_000n;
const reportBlock = payoutBlock - 5n;
const head = 100_000n;
const hex = (height: bigint) => `0x${height.toString(16)}`;
const blockHash = (height: bigint) => `0x${height.toString(16).padStart(64, "0")}`;
const words = (...values: bigint[]) => `0x${values.map(value => value.toString(16).padStart(64, "0")).join("")}`;

test("recovers an archived payout when the index is missing, unreadable or stale, under a shared RPC budget", async t => {
  let state = "settled";
  let attemptedIndex = false;
  let indexHint: bigint | undefined;
  let indexResponse: Response | undefined;
  let hintTimedOut = false;
  let lookupRequests = 0;
  let receiptReads = 0;
  let finalResult: readonly [unknown, unknown] | undefined;
  const finalizedStateReads: string[] = [];
  let logOverride: { address: string; result: unknown; both?: boolean } | undefined;
  const overriddenLogReads: string[] = [];
  const signals = new Set<AbortSignal | null | undefined>();
  const stateProbes: bigint[] = [];
  const ranges: Array<{ from: bigint; to: bigint }> = [];

  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(input));
    if (hostname === "data-api.polymarket.com") {
      attemptedIndex = true;
      if (indexResponse) return indexResponse;
      return indexHint === undefined ? new Response(null, { status: 503 }) : Response.json({ data: [
        { condition_id: condition, resolved_block: Number(indexHint), status: "resolved" },
      ] });
    }
    if (attemptedIndex) {
      lookupRequests++;
      signals.add(init?.signal);
    }
    const { id, method, params } = JSON.parse(String(init?.body));
    let result: unknown;
    if (method === "eth_getBlockByNumber") {
      const height = params[0] === "finalized" ? (state === "budget" ? 1n << 62n : head) : BigInt(params[0]);
      result = { number: hex(height), hash: blockHash(height), transactions: [
        ...(height === payoutBlock ? [settlementTransaction] : []), ...(height === reportBlock ? [reportTransaction] : []),
      ] };
    } else if (method === "eth_getLogs") {
      const { address, topics, fromBlock, toBlock } = params[0];
      assert.equal(topics[1], condition);
      const from = BigInt(fromBlock);
      const to = BigInt(toBlock);
      result = [];
      if (address === polygonBinary) {
        assert.equal(topics[0], payoutTopic);
        ranges.push({ from, to });
        if (state === "foreign-hint" && from === indexHint && to === indexHint) {
          result = [{ address, topics: [payoutTopic, windows[0].polymarket.condition], transactionHash: settlementTransaction }];
        }
        if (state === "slow-hint" && from === indexHint && to === indexHint) {
          await delay(3_000, undefined, { signal: init?.signal ?? undefined }).catch((error: unknown) => {
            hintTimedOut = init?.signal?.aborted === true;
            throw error;
          });
        }
        if (from <= payoutBlock && payoutBlock <= to && state !== "missing-log") {
          result = [{ address, topics: [payoutTopic,
            state === "foreign" ? windows[0].polymarket.condition : condition], transactionHash: settlementTransaction }];
        }
      } else {
        assert.equal(address, polygonReporter);
        assert.equal(topics[0], reportTopic);
        assert(from <= reportBlock && reportBlock <= to);
        result = [{ address, topics, transactionHash: reportTransaction }];
      }
      if (logOverride && address === logOverride.address) {
        overriddenLogReads.push(hostname);
        if (logOverride.both || hostname === "polygon.drpc.org") result = logOverride.result;
      }
    } else if (method === "eth_getTransactionReceipt") {
      receiptReads++;
      const isReport = params[0] === reportTransaction;
      assert.equal(params[0], isReport ? reportTransaction : settlementTransaction);
      const height = isReport ? reportBlock : payoutBlock;
      result = { transactionHash: params[0], status: "0x1", blockNumber: hex(height), blockHash: blockHash(height), logs: [{
        address: isReport ? polygonReporter : polygonBinary,
        topics: [isReport ? reportTopic : payoutTopic, condition, question],
        transactionHash: params[0],
        data: isReport ? words(53_100n, 53_200n, 1_000_000n) : words(32n, 2n, 1_000_000n, 0n),
      }] };
    } else {
      assert.equal(method, "eth_call");
      if (params[0].data.startsWith("0x8b005065")) {
        if (params[1] === "finalized") {
          if (finalResult) {
            finalizedStateReads.push(hostname);
            result = finalResult[hostname === "polygon.drpc.org" ? 0 : 1];
          } else {
            result = words(state === "unsettled" ? 0n : 1n);
          }
        } else {
          stateProbes.push(BigInt(params[1]));
          if (state === "offline") return new Response(null, { status: 503 });
          result = words(state === "budget" || BigInt(params[1]) >= payoutBlock ? 1n : 0n);
        }
      } else {
        assert.equal(params[1], "finalized");
        result = params[0].data.startsWith("0x310e8bae")
          ? words(0x4254435f5553445f545741505f36300000000000000000000000000000000000n,
            900n, BigInt(pair.opensAt), BigInt(pair.closesAt))
          : question;
      }
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const proof = await replayPolymarket(pair);
  assert.equal(proof?.outcome, "UP");
  assert.equal(proof?.records[1].url, `https://polygonscan.com/tx/${settlementTransaction}`);
  assert.equal(ranges[0].to, head);
  assert.equal(ranges[0].from, head - 256n);
  assert(stateProbes[0] === head && stateProbes.length < 20);
  const archiveRange = ranges.at(-1)!;
  assert(archiveRange.to - archiveRange.from + 1n <= 64n);
  assert(archiveRange.from <= payoutBlock && payoutBlock <= archiveRange.to);

  const providers = ["polygon.drpc.org", "polygon-bor-rpc.publicnode.com"];
  for (const unreadable of ["0x", "0x1234", words(2n), 42]) {
    finalResult = [unreadable, words(1n)];
    finalizedStateReads.length = 0;
    assert.deepEqual(await replayPolymarket(pair), proof);
    assert.deepEqual(finalizedStateReads, providers);
  }
  for (const fallback of [["0x", words(0n)], [words(0n), "0x"], [words(0n), words(0n)]] as const) {
    finalResult = fallback;
    attemptedIndex = false;
    finalizedStateReads.length = 0;
    assert.equal(await replayPolymarket(pair), null);
    assert.deepEqual(finalizedStateReads, providers);
    assert.equal(attemptedIndex, false);
  }
  finalResult = ["0x", words(2n)];
  finalizedStateReads.length = 0;
  await assert.rejects(replayPolymarket(pair), { status: 503 });
  assert.deepEqual(finalizedStateReads, providers);
  assert.equal(attemptedIndex, false);
  finalResult = undefined;

  const payoutLog = { address: polygonBinary, topics: [payoutTopic, condition], transactionHash: settlementTransaction };
  const reportLog = { address: polygonReporter, topics: [reportTopic, condition], transactionHash: reportTransaction };
  indexHint = payoutBlock;
  for (const log of [payoutLog, reportLog]) {
    for (const result of [{ length: 1 }, [null], [{ ...log, transactionHash: null }], [{ ...log, transactionHash: "0x0" }]]) {
      logOverride = { address: log.address, result };
      overriddenLogReads.length = 0;
      receiptReads = 0;
      assert.deepEqual(await replayPolymarket(pair), proof);
      assert.deepEqual(overriddenLogReads, ["polygon.drpc.org", "polygon-bor-rpc.publicnode.com"]);
      assert.equal(receiptReads, 2);
    }
  }
  for (const result of [
    [payoutLog, payoutLog],
    [{ ...payoutLog, removed: true }],
    [{ ...payoutLog, address: polygonReporter }],
    [{ ...payoutLog, topics: [reportTopic, condition] }],
  ]) {
    logOverride = { address: polygonBinary, result };
    overriddenLogReads.length = 0;
    receiptReads = 0;
    await assert.rejects(replayPolymarket(pair), { status: 422 });
    assert.deepEqual(overriddenLogReads, ["polygon.drpc.org"]);
    assert.equal(receiptReads, 0);
  }
  logOverride = { address: polygonBinary, result: [{ ...payoutLog, transactionHash: null }], both: true };
  attemptedIndex = false;
  lookupRequests = 0;
  receiptReads = 0;
  await assert.rejects(replayPolymarket(pair), { status: 503 });
  assert(lookupRequests <= 24);
  assert.equal(receiptReads, 0);
  logOverride = undefined;
  indexHint = undefined;

  for (const body of [null, { data: {} }, { data: [null] }]) {
    indexResponse = Response.json(body);
    ranges.length = 0;
    assert.deepEqual(await replayPolymarket(pair), proof);
    assert.deepEqual(ranges[0], { from: head - 256n, to: head });
  }
  indexResponse = Response.json({ data: [null,
    { condition_id: condition, resolved_block: Number(payoutBlock), status: "resolved" },
  ] });
  ranges.length = 0;
  assert.deepEqual(await replayPolymarket(pair), proof);
  assert.deepEqual(ranges, [{ from: payoutBlock, to: payoutBlock }]);
  indexResponse = undefined;

  for (const hint of [payoutBlock, payoutBlock - 1n, head + 1n]) {
    indexHint = hint;
    ranges.length = 0;
    stateProbes.length = 0;
    assert.deepEqual(await replayPolymarket(pair), proof);
    if (hint > head) {
      assert.equal(ranges[0].to, head);
      assert(stateProbes.length > 0);
    } else {
      assert.deepEqual(ranges[0], { from: hint, to: hint });
      assert.equal(stateProbes.length > 0, hint !== payoutBlock);
    }
  }

  indexHint = payoutBlock - 1n;
  state = "slow-hint";
  ranges.length = 0;
  assert.deepEqual(await replayPolymarket(pair), proof);
  assert(hintTimedOut);
  assert.equal(ranges.filter(({ from, to }) => from === indexHint && to === indexHint).length, 1);

  state = "foreign-hint";
  ranges.length = 0;
  stateProbes.length = 0;
  receiptReads = 0;
  await assert.rejects(replayPolymarket(pair), { status: 422 });
  assert.deepEqual(ranges, [{ from: indexHint, to: indexHint }]);
  assert.equal(stateProbes.length, 0);
  assert.equal(receiptReads, 0);

  state = "budget";
  for (const hint of [undefined, payoutBlock - 1n]) {
    indexHint = hint;
    attemptedIndex = false;
    lookupRequests = 0;
    signals.clear();
    await assert.rejects(replayPolymarket(pair), { status: 503 });
    assert.equal(lookupRequests, 24);
    assert.equal(signals.size, hint === undefined ? 1 : 2);
    assert([...signals].every(signal => signal instanceof AbortSignal));
  }

  indexHint = undefined;
  for (const failure of ["foreign", "missing-log", "offline"]) {
    state = failure;
    receiptReads = 0;
    await assert.rejects(replayPolymarket(pair), { status: failure === "foreign" ? 422 : 503 });
    assert.equal(receiptReads, 0);
  }

  state = "unsettled";
  attemptedIndex = false;
  stateProbes.length = 0;
  ranges.length = 0;
  assert.equal(await replayPolymarket(pair), null);
  assert.equal(attemptedIndex, false);
  assert.equal(stateProbes.length, 0);
  assert.equal(ranges.length, 0);

  state = "offline";
  assert.deepEqual(await replayPolymarket(pair, settlementTransaction, reportTransaction), proof);
  assert.equal(attemptedIndex, false);
  assert.equal(stateProbes.length, 0);
  assert.equal(ranges.length, 0);
});
