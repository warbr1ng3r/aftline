import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { GET as readForecastReceipt } from "../app/api/forecast/receipt/route";
import windows from "../app/evidence/btc-windows.json";
import { forecastExample as pair } from "../lib/forecast-market";
import { replayPinnedPolymarket, replayPinnedPolymarketForCompare, replayPolymarket } from "../lib/forecast-receipt";
import capture from "./fixtures/forecast-receipt-concurrency.json" with { type: "json" };

const { reportTransaction, settlementTransaction, condition } = windows.find(window => window.opensAt === pair.opensAt)!.polymarket;
const polygonBinary = "0x1000008dd9001b968442c1000017eae6e0da00ba";
const polygonReporter = "0xc12ec12e0000326890ca5560def5eb5c22b16814";
const payoutTopic = "0xe560c1a2847d4cf2e66de11fe592605556989449f38cc3ab96e2e287daa68caa";
const reportTopic = "0xdc53ded0d26e27b31f5cf0e3d4c9c4bbf186d45abf6b5f88af0b1534bfbe677f";
// Finalized computeQuestionId response for forecastExample's December 3 16:15 UTC BTC window.
const question = "0x4534691ad72f061377e176a4d867f796251a40cfebd968af2a329d85705f627c";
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
  const searchTimeouts: number[] = [];
  const timeout = AbortSignal.timeout;
  const stateProbes: bigint[] = [];
  const ranges: Array<{ from: bigint; to: bigint }> = [];

  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    if (milliseconds === 5_000 || milliseconds === 1_000) searchTimeouts.push(milliseconds);
    return timeout(milliseconds);
  });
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
  assert.equal(proof?.records[1].url, `https://polygon.blockscout.com/tx/${settlementTransaction}`);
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
    searchTimeouts.length = 0;
    await assert.rejects(replayPolymarket(pair), { status: 503 });
    assert.equal(lookupRequests, 24);
    assert.deepEqual(searchTimeouts, hint === undefined ? [5_000] : [5_000, 1_000]);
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

test("keeps archive lookup hints only when the exact payout remains unavailable", async t => {
  const scope = { ...capture.receipt.window, polymarket: capture.receipt.polymarket };
  const [,, report, payout] = new URL(capture.path, "http://localhost").searchParams.get("receipt")!.split(",");
  const records = new Map(capture.captured.map(entry => [JSON.stringify([entry.method, entry.param]), entry.result]));
  const payoutReceipt = records.get(JSON.stringify(["eth_getTransactionReceipt", payout]));
  const reportReceipt = records.get(JSON.stringify(["eth_getTransactionReceipt", report]));
  assert(payoutReceipt && typeof payoutReceipt === "object" && "blockNumber" in payoutReceipt &&
    typeof payoutReceipt.blockNumber === "string" && "logs" in payoutReceipt && Array.isArray(payoutReceipt.logs));
  assert(reportReceipt && typeof reportReceipt === "object" && "logs" in reportReceipt && Array.isArray(reportReceipt.logs));
  const payoutLogs = payoutReceipt.logs;
  const reportLogs = reportReceipt.logs;
  const height = BigInt(payoutReceipt.blockNumber);
  let indexLimits: [string | null, string | null] = ["23", "61"];
  let rangeLimits: [string | null, string | null] = [null, null];
  let resultMode: "unavailable" | "recovered" | "foreign" = "unavailable";
  let requests = 0;
  let indexRequests = 0;
  const indexed = () => Response.json({ data: [{ condition_id: scope.polymarket.condition, resolved_block: Number(height), status: "resolved" }] });
  const replyWithHint = (status: number, hint: string) => () => new Response(null, { status, headers: { "Retry-After": hint } });
  let resolutionResponse = indexed;
  const now = scope.closesAt * 1_000 + 120_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(input));
    if (hostname === "data-api.polymarket.com") {
      indexRequests++;
      return resolutionResponse();
    }
    requests++;
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "eth_call" && params[0].to === polygonBinary) {
      if (params[1] === "finalized") return reply(words(1n));
      return new Response(null, { status: 503 });
    }
    if (method === "eth_getLogs") {
      if (params[0].address === polygonReporter) return reply(reportLogs);
      const { fromBlock, toBlock } = params[0];
      const indexed = BigInt(fromBlock) === height && BigInt(toBlock) === height;
      if (!indexed && resultMode !== "unavailable") {
        assert(BigInt(fromBlock) <= height && BigInt(toBlock) >= height);
        return reply(resultMode === "recovered" ? payoutLogs : payoutLogs.map(log => ({
          ...log, topics: [log.topics[0], condition],
        })));
      }
      const hint = (indexed ? indexLimits : rangeLimits)[hostname === "polygon.drpc.org" ? 0 : 1];
      return hint === null ? reply([]) : new Response(null, { status: 429, headers: { "Retry-After": hint } });
    }
    const captured = records.get(JSON.stringify([method, params[0]]));
    assert.notEqual(captured, undefined, `Unexpected ${method} read`);
    return reply(captured);
  });

  for (const [indexed, ranged, retryAfter] of [
    [["23", "61"], [null, null], 61],
    [["23", "61"], ["73", null], 73],
    [["0", "-1"], [null, null], 0],
    [["-1", "invalid"], [null, null], undefined],
  ] as const) {
    indexLimits = [...indexed];
    rangeLimits = [...ranged];
    requests = 0;
    await assert.rejects(replayPolymarket(scope), { status: 503, retryAfter });
    assert.equal(requests, 10);
  }

  const delayedIndex = replyWithHint(429, "91");
  const datedIndex = replyWithHint(429, new Date(now + 61_000).toUTCString());
  for (const [response, ranged, retryAfter] of [
    [delayedIndex, ["73", null], 91],
    [datedIndex, ["73", null], 73],
    [datedIndex, [null, null], 61],
    [replyWithHint(429, "0"), [null, null], 0],
    [replyWithHint(429, "invalid"), [null, null], undefined],
    [replyWithHint(503, "91"), [null, null], 91],
    [replyWithHint(502, "91"), [null, null], undefined],
    [() => Response.json({ data: [] }), [null, null], undefined],
  ] as const) {
    resolutionResponse = response;
    rangeLimits = [...ranged];
    requests = 0;
    indexRequests = 0;
    await assert.rejects(replayPolymarket(scope), { status: 503, retryAfter });
    assert.equal(requests, 8);
    assert.equal(indexRequests, 1);
  }

  indexLimits = ["23", "61"];
  for (const [response, recoveredCalls, foreignCalls] of [[indexed, 11, 5], [delayedIndex, 9, 3]] as const) {
    resolutionResponse = response;
    resultMode = "recovered";
    requests = 0;
    indexRequests = 0;
    const verified = await replayPolymarket(scope);
    assert.equal(verified?.outcome, scope.polymarket.outcome);
    assert.deepEqual(verified?.records, scope.polymarket.proofs);
    assert.equal(requests, recoveredCalls);
    assert.equal(indexRequests, 1);

    resultMode = "foreign";
    requests = 0;
    indexRequests = 0;
    await assert.rejects(replayPolymarket(scope), { status: 422, retryAfter: undefined });
    assert.equal(requests, foreignCalls);
    assert.equal(indexRequests, 1);
  }
});

test("keeps reserve provider delays for pending Polygon payout and reporter calls", async t => {
  const scope = { ...capture.receipt.window, polymarket: capture.receipt.polymarket };
  const [,, report, payout] = new URL(capture.path, "http://localhost").searchParams.get("receipt")!.split(",");
  const key = (method: string, value: unknown) => JSON.stringify([method, value]);
  const records = new Map(capture.captured.map(entry => [key(entry.method, entry.param), entry.result]));
  function receipt(id: string) {
    const record = records.get(key("eth_getTransactionReceipt", id));
    assert(record && typeof record === "object" && "logs" in record && Array.isArray(record.logs) &&
      "blockNumber" in record && typeof record.blockNumber === "string");
    return record;
  }
  const payoutReceipt = receipt(payout);
  const reportReceipt = receipt(report);
  const hosts = ["polygon.drpc.org", "polygon-bor-rpc.publicnode.com"];
  const observed: string[] = [];
  let indexReads = 0;
  let archived = false;
  let archiveReads = 0;
  let selector = "0x8b005065";
  let preferred: unknown = words(0n);
  let reserve: "limited" | "pending" | "healthy" = "limited";
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(input));
    if (hostname === "data-api.polymarket.com") {
      indexReads++;
      if (archived) return new Response(null, { status: 503 });
      return Response.json({ data: [{ condition_id: scope.polymarket.condition,
        resolved_block: Number(BigInt(payoutReceipt.blockNumber)), status: "resolved" }] });
    }
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "eth_call" && params[0].data.startsWith(selector)) {
      assert.equal(params[1], "finalized");
      observed.push(hostname);
      if (hostname === hosts[0] || reserve === "pending") return reply(preferred);
      if (reserve === "limited") return new Response(null, { status: 429, headers: { "Retry-After": "61" } });
    }
    if (method === "eth_call" && params[0].to === polygonBinary) {
      if (!archived || params[1] === "finalized") return reply(words(1n));
      if (hostname === hosts[0]) return new Response(null, { status: 503 });
      assert.equal(hostname, "tenderly.rpc.polygon.community");
      archiveReads++;
      return reply(words(BigInt(params[1]) >= BigInt(payoutReceipt.blockNumber) ? 1n : 0n));
    }
    if (method === "eth_getBlockByNumber" && archived && params[0] === "finalized") {
      return reply({ number: "0x5de238c" }); // Finalized after the genuine December 4 06:30 UTC payout.
    }
    if (method === "eth_getLogs") {
      if (params[0].address === polygonReporter) return reply(reportReceipt.logs);
      const { fromBlock, toBlock } = params[0];
      const height = BigInt(payoutReceipt.blockNumber);
      return reply(BigInt(fromBlock) <= height && height <= BigInt(toBlock) ? payoutReceipt.logs : []);
    }
    const found = records.get(key(method, params[0]));
    assert.notEqual(found, undefined, `Unexpected ${method}`);
    return reply(found);
  });

  for (const [phase, prefix, pendingValue] of [
    ["BinaryModule state", "0x8b005065", words(0n)], ["reporter window", "0x310e8bae", "0x"],
  ] as const) {
    await t.test(phase, async () => {
      selector = prefix;
      preferred = pendingValue;
      reserve = "limited";
      indexReads = 0;
      observed.length = 0;
      await assert.rejects(replayPolymarket(scope), { status: 503, retryAfter: 61 });
      assert.deepEqual(observed, hosts);
      if (prefix === "0x8b005065") assert.equal(indexReads, 0);

      reserve = "pending";
      observed.length = 0;
      if (prefix === "0x8b005065") {
        assert.equal(await replayPolymarket(scope), null);
        assert.equal(indexReads, 0);
      } else {
        await assert.rejects(replayPolymarket(scope), { status: 503, retryAfter: undefined });
      }
      assert.deepEqual(observed, hosts);

      reserve = "healthy";
      observed.length = 0;
      const verified = await replayPolymarket(scope);
      const prices = [scope.polymarket.open, scope.polymarket.close].map(value => {
        const [whole, fraction = ""] = value.split(".");
        return BigInt(whole + fraction.padEnd(18, "0"));
      });
      assert.deepEqual(verified, { outcome: scope.polymarket.outcome, open: prices[0], close: prices[1], records: scope.polymarket.proofs });
      assert.deepEqual(observed, hosts);
    });
  }

  selector = "0x310e8bae";
  preferred = words(0n, 900n, BigInt(scope.opensAt), BigInt(scope.closesAt));
  observed.length = 0;
  await assert.rejects(replayPolymarket(scope), { status: 422, retryAfter: undefined });
  assert.deepEqual(observed, [hosts[0]]);

  await t.test("derives the question locally for pinned and historical RPC recovery", async () => {
    selector = "0xefbcb9d5";
    preferred = "0x";
    reserve = "limited";
    observed.length = 0;
    const pinned = await replayPinnedPolymarket(scope, payout, report);
    assert.equal(pinned.evidence?.outcome, scope.polymarket.outcome);
    assert.deepEqual(pinned.evidence?.records, scope.polymarket.proofs);
    archived = true;
    assert.deepEqual(await replayPolymarket(scope), pinned.evidence);
    assert(archiveReads > 0);
    assert.deepEqual(observed, []);
  });
});

test("prefers the finalized-head provider for Polygon state without reordering payout logs", async t => {
  const { window, polymarket } = capture.receipt;
  const scope = { ...window, polymarket };
  const primary = "polygon.drpc.org";
  const reserve = "polygon-bor-rpc.publicnode.com";
  const key = (method: string, param: unknown) => JSON.stringify([method, param]);
  const captured = new Map(capture.captured.map(entry => [key(entry.method, entry.param), entry.result]));
  const report = new URL(polymarket.proofs[0].url).pathname.split("/").at(-1)!;
  const payout = new URL(polymarket.proofs[1].url).pathname.split("/").at(-1)!;
  const receipt = captured.get(key("eth_getTransactionReceipt", payout));
  assert(receipt && typeof receipt === "object" && "blockNumber" in receipt && typeof receipt.blockNumber === "string" &&
    "logs" in receipt && Array.isArray(receipt.logs));
  const { blockNumber, logs } = receipt;
  let mode: "transport" | "recover" | "pending" | "foreign" = "transport";
  const discovery: string[] = [];
  let indexReads = 0;
  let failedPrimaryCalls = 0;
  let logIdentity: { receipt: string; hash: string } | undefined;

  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(input));
    if (hostname === "data-api.polymarket.com") {
      indexReads++;
      return Response.json({ data: [{ condition_id: polymarket.condition, resolved_block: Number(BigInt(blockNumber)), status: "resolved" }] });
    }
    assert(hostname === primary || hostname === reserve);
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const [target, tag] = params;
    const state = method === "eth_call" && target.to === polygonBinary;
    const payoutLogs = method === "eth_getLogs" && target.address === polygonBinary;
    if (state || payoutLogs) discovery.push(hostname + " " + method);
    if (hostname === primary && (mode === "transport" || method === "eth_getBlockByNumber" && target === "finalized")) {
      failedPrimaryCalls++;
      throw new TypeError("fetch failed");
    }
    if (state) {
      assert.equal(tag, "finalized");
      if (mode === "pending") return hostname === reserve ? reply(words(0n)) :
        new Response(null, { status: 429, headers: { "Retry-After": "61" } });
      return reply(mode === "recover" && hostname === reserve ? null : words(1n));
    }
    if (payoutLogs) {
      assert.equal(target.fromBlock, blockNumber);
      assert.equal(target.toBlock, blockNumber);
      if (mode === "foreign" && hostname === primary) return reply([]);
      if (mode === "foreign" && hostname === reserve) {
        return reply(logs.map(log => ({ ...log, topics: [log.topics[0], condition] })));
      }
      return reply(logs);
    }
    if (method === "eth_getLogs") {
      const record = captured.get(key("eth_getTransactionReceipt", report));
      assert(record && typeof record === "object" && "logs" in record);
      return reply(record.logs);
    }
    const result = captured.get(key(method, target));
    assert.notEqual(result, undefined, `Unexpected ${hostname} ${method}`);
    if (method === "eth_getTransactionReceipt" && logIdentity && target === logIdentity.receipt) {
      assert(result && typeof result === "object" && "logs" in result && Array.isArray(result.logs));
      const { hash } = logIdentity;
      return reply({ ...result, logs: result.logs.map(log => ({ ...log, transactionHash: hash })) });
    }
    return reply(result);
  });

  const proof = await replayPolymarket(scope);
  assert.equal(proof?.outcome, polymarket.outcome);
  assert.deepEqual(proof?.records, polymarket.proofs);
  assert.deepEqual({ discovery, failedPrimaryCalls, indexReads }, {
    discovery: [reserve + " eth_call", primary + " eth_getLogs", reserve + " eth_getLogs"], failedPrimaryCalls: 6, indexReads: 1,
  });

  mode = "recover";
  discovery.length = 0;
  assert.deepEqual(await replayPolymarket(scope), proof);
  assert.deepEqual(discovery, [reserve + " eth_call", primary + " eth_call", primary + " eth_getLogs"]);

  mode = "pending";
  discovery.length = 0;
  indexReads = 0;
  await assert.rejects(replayPolymarket(scope), { status: 503, retryAfter: 61 });
  assert.deepEqual(discovery, [reserve + " eth_call", primary + " eth_call"]);
  assert.equal(indexReads, 0);

  mode = "foreign";
  discovery.length = 0;
  await assert.rejects(replayPolymarket(scope), { status: 422 });
  assert.deepEqual(discovery, [reserve + " eth_call", primary + " eth_getLogs", reserve + " eth_getLogs"]);

  mode = "transport";
  for (const receiptId of [report, payout]) {
    logIdentity = { receipt: receiptId, hash: `0x${"0".repeat(64)}` };
    await assert.rejects(replayPolymarket(scope), { status: 422, message: "The Polygon event does not match the transaction receipt." });
    logIdentity = { receipt: receiptId, hash: receiptId.toUpperCase() };
    assert.deepEqual(await replayPolymarket(scope), proof);
  }
});

test("keeps the original RPC available for indexed and broad Polygon searches", async t => {
  const { window, polymarket } = capture.receipt;
  const scope = { ...window, polymarket };
  const primary = "polygon.drpc.org";
  const reserve = "polygon-bor-rpc.publicnode.com";
  const key = (method: string, value: unknown) => JSON.stringify([method, value]);
  const records = new Map(capture.captured.map(entry => [key(entry.method, entry.param), entry.result]));
  const [,, report, payout] = new URL(capture.path, "http://localhost").searchParams.get("receipt")!.split(",");
  const payoutReceipt = records.get(key("eth_getTransactionReceipt", payout));
  const priceReceipt = records.get(key("eth_getTransactionReceipt", report));
  assert(payoutReceipt && typeof payoutReceipt === "object" && "blockNumber" in payoutReceipt && typeof payoutReceipt.blockNumber === "string" &&
    "logs" in payoutReceipt && Array.isArray(payoutReceipt.logs));
  assert(priceReceipt && typeof priceReceipt === "object" && "logs" in priceReceipt);
  const height = payoutReceipt.blockNumber;
  const timeout = AbortSignal.timeout;
  let budget = new AbortController();
  let hint = new AbortController();
  let mode: "only-exact" | "indexed" | "unindexed" | "unavailable" = "only-exact";
  let receiptReads = 0;
  const lookup: string[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 5_000 ? budget.signal : ms === 1_000 ? hint.signal : timeout(ms));
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(input));
    if (hostname === "data-api.polymarket.com") {
      return mode === "indexed" || mode === "only-exact" ? Response.json({ data: [{ condition_id: polymarket.condition,
        resolved_block: Number(BigInt(height)), status: "resolved" }] }) :
        new Response(null, { status: 429, headers: { "Retry-After": "61" } });
    }
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const [target] = params;
    if (method === "eth_getBlockByNumber" && target === "finalized" && hostname === primary) throw new TypeError("fetch failed");
    if (method === "eth_call" && target.to === polygonBinary) {
      return reply(words(params[1] === "finalized" || BigInt(params[1]) >= BigInt(height) ? 1n : 0n));
    }
    if (method === "eth_getLogs" && target.address === polygonBinary) {
      const exact = target.fromBlock === height && target.toBlock === height;
      lookup.push(hostname + (exact ? " exact" : " range"));
      if (mode === "only-exact" && !exact) return reply([]);
      if (hostname === primary && mode === "indexed" && exact) return reply([]);
      if (hostname === reserve) {
        const deadline = exact ? hint : budget;
        deadline.abort(new DOMException("The read timed out", "TimeoutError"));
        assert(init?.signal?.aborted);
        throw init.signal.reason;
      }
      if (mode === "unavailable") return new Response(null, { status: 429, headers: { "Retry-After": "23" } });
      assert(BigInt(target.fromBlock) <= BigInt(height) && BigInt(target.toBlock) >= BigInt(height));
      return reply(payoutReceipt.logs);
    }
    if (method === "eth_getLogs") return reply(priceReceipt.logs);
    if (method === "eth_getTransactionReceipt") receiptReads++;
    const record = records.get(key(method, target));
    assert.notEqual(record, undefined, `Unexpected ${hostname} ${method}`);
    return reply(record);
  });

  for (const phase of ["only-exact", "indexed", "unindexed", "unavailable"] as const) {
    await t.test(phase, async () => {
      mode = phase;
      lookup.length = 0;
      receiptReads = 0;
      budget = new AbortController();
      hint = new AbortController();
      if (phase === "unavailable") {
        await assert.rejects(replayPolymarket(scope), { status: 503, retryAfter: 61 });
        assert.deepEqual(lookup, [primary + " range", reserve + " range"]);
        assert.equal(receiptReads, 0);
        return;
      }
      const proof = await replayPolymarket(scope);
      assert.equal(proof?.outcome, polymarket.outcome);
      assert.deepEqual(proof?.records, polymarket.proofs);
      const expected = phase === "only-exact" ? [primary + " exact"] :
        phase === "indexed" ? [primary + " exact", reserve + " exact", primary + " range"] : [primary + " range"];
      assert.deepEqual(lookup, expected);
      assert.equal(receiptReads, 2);
    });
  }
});

test("prestarts the reserve for a slow broad payout lookup while preserving primary priority", async t => {
  const { window, polymarket } = capture.receipt;
  const scope = { ...window, polymarket };
  const primary = "polygon.drpc.org";
  const reserve = "polygon-bor-rpc.publicnode.com";
  const key = (method: string, value: unknown) => JSON.stringify([method, value]);
  const records = new Map(capture.captured.map(entry => [key(entry.method, entry.param), entry.result]));
  const [,, report, payout] = new URL(capture.path, "http://localhost").searchParams.get("receipt")!.split(",");
  const payoutReceipt = records.get(key("eth_getTransactionReceipt", payout));
  const priceReceipt = records.get(key("eth_getTransactionReceipt", report));
  assert(payoutReceipt && typeof payoutReceipt === "object" && "logs" in payoutReceipt && Array.isArray(payoutReceipt.logs));
  assert(priceReceipt && typeof priceReceipt === "object" && "logs" in priceReceipt);
  const logs = payoutReceipt.logs;
  const foreign = logs.map(log => ({ ...log, topics: [log.topics[0], condition] }));
  const limited = (retryAfter: string) => new Response(null, { status: 429, headers: { "Retry-After": retryAfter } });
  const timeout = AbortSignal.timeout;
  let mode: "fast" | "hung-primary" | "slow-primary" | "foreign-primary" | "throttled" | "hung-reserve" = "fast";
  let budget = new AbortController();
  let primaryStarted = Promise.withResolvers<void>();
  let completePrimary = Promise.withResolvers<void>();
  let completeReserve = Promise.withResolvers<void>();
  const lookup: string[] = [];
  let receiptReads = 0;
  const signals = new Map<string, AbortSignal>();

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 5_000 ? budget.signal : timeout(ms));
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(input));
    if (hostname === "data-api.polymarket.com") return Response.json({ data: [] });
    assert(hostname === primary || hostname === reserve);
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const [target, tag] = params;
    if (method === "eth_call" && target.to === polygonBinary) {
      return tag === "finalized" ? reply(words(1n)) : new Response(null, { status: 503 });
    }
    if (method === "eth_getLogs" && target.address === polygonBinary) {
      lookup.push(hostname);
      assert.equal(target.topics[1], polymarket.condition);
      if (init?.signal) signals.set(hostname, init.signal);
      if (hostname === reserve) {
        if (mode === "slow-primary") return reply(foreign);
        if (mode === "throttled") return limited("61");
        if (mode === "hung-reserve") await completeReserve.promise;
        return reply(logs);
      }
      primaryStarted.resolve();
      if (mode !== "fast") await completePrimary.promise;
      if (mode === "foreign-primary") return reply(foreign);
      if (mode === "throttled") return limited("23");
      if (mode === "hung-reserve") return reply([]);
      return reply(logs);
    }
    if (method === "eth_getLogs") return reply(priceReceipt.logs);
    if (method === "eth_getTransactionReceipt") receiptReads++;
    const record = records.get(key(method, target));
    assert.notEqual(record, undefined, `Unexpected ${hostname} ${method}`);
    return reply(record);
  });

  for (const phase of ["fast", "hung-primary", "slow-primary", "foreign-primary", "throttled", "hung-reserve"] as const) {
    await t.test(phase, async () => {
      mode = phase;
      budget = new AbortController();
      primaryStarted = Promise.withResolvers<void>();
      completePrimary = Promise.withResolvers<void>();
      completeReserve = Promise.withResolvers<void>();
      receiptReads = 0;
      lookup.length = 0;
      signals.clear();
      const result = replayPolymarket(scope);
      let finished = false;
      void result.then(() => { finished = true; }, () => { finished = true; });
      await primaryStarted.promise;
      try {
        if (phase === "fast") {
          assert.deepEqual((await result)?.records, polymarket.proofs);
          t.mock.timers.tick(5_000);
          assert.deepEqual(lookup, [primary]);
          return;
        }
        t.mock.timers.tick(1_000);
        await setImmediate();
        assert.deepEqual(lookup, [primary, reserve]);
        assert.equal(signals.get(primary)?.aborted, false);
        assert.equal(finished, false);
        if (phase !== "hung-primary") completePrimary.resolve();
        if (phase === "hung-reserve") await setImmediate();
        if (phase === "hung-primary" || phase === "hung-reserve") budget.abort();
        if (phase === "hung-reserve") {
          await setImmediate();
          assert(finished, "the search must not wait for a reserve past its deadline");
          await assert.rejects(result, { status: 503 });
          assert.equal(receiptReads, 0);
        } else if (phase === "foreign-primary" || phase === "throttled") {
          await assert.rejects(result, phase === "foreign-primary" ? { status: 422 } : { status: 503, retryAfter: 61 });
          assert.equal(receiptReads, 0);
        } else {
          const proof = await result;
          assert.equal(proof?.outcome, polymarket.outcome);
          assert.deepEqual(proof?.records, polymarket.proofs);
          assert.equal(receiptReads, 2);
        }
        assert.equal(signals.get(reserve)?.aborted, true);
        assert.deepEqual(lookup, [primary, reserve]);
      } finally {
        completePrimary.resolve();
        completeReserve.resolve();
        budget.abort();
        await result.catch(() => undefined);
      }
    });
  }
});

test("preserves throttling across pinned Polygon receipts and canonical block reads", async t => {
  const scope = capture.receipt.window;
  const [,, report, payout] = new URL(capture.path, "http://localhost").searchParams.get("receipt")!.split(",");
  const key = (method: string, value: unknown) => JSON.stringify([method, value]);
  const recorded = new Map(capture.captured.map(entry => [key(entry.method, entry.param), entry.result]));
  const payoutReceipt = recorded.get(key("eth_getTransactionReceipt", payout));
  const reportReceipt = recorded.get(key("eth_getTransactionReceipt", report));
  assert(payoutReceipt && typeof payoutReceipt === "object" && "blockNumber" in payoutReceipt);
  assert(reportReceipt && typeof reportReceipt === "object" && "blockNumber" in reportReceipt);
  const primary = "polygon.drpc.org";
  let fault: "receipts" | "blocks" | "partial" | "missing-report" | "partial-block" | "rejected" | undefined;
  let rejectedReportReadFinished = false;
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(input));
    const { id, method, params } = JSON.parse(String(init?.body));
    const value = params[0];
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const unavailable = () => new Response(null, { status: 503 });
    const limited = async () => {
      await setImmediate();
      if (fault === "rejected") rejectedReportReadFinished = true;
      return new Response(null, { status: 429, headers: { "Retry-After": hostname === primary ? "23" : "61" } });
    };
    if (method === "eth_getTransactionReceipt") {
      if (value === payout && ["receipts", "partial", "partial-block"].includes(fault ?? "")) return limited();
      if (value === report && (fault === "receipts" || fault === "missing-report")) return unavailable();
      if (fault === "rejected") {
        if (value === payout) return reply({ ...payoutReceipt, status: "0x0" });
        return limited();
      }
    }
    if (method === "eth_getBlockByNumber") {
      if (fault === "blocks" && value === payoutReceipt.blockNumber) return unavailable();
      if (fault === "blocks" && value === reportReceipt.blockNumber) return limited();
      if (fault === "partial-block" && value === reportReceipt.blockNumber) return unavailable();
    }
    const result = recorded.get(key(method, value));
    assert.notEqual(result, undefined, `Unexpected ${method} read`);
    return reply(result);
  });

  const strict = () => replayPinnedPolymarket(scope, payout, report);
  const partial = () => replayPinnedPolymarketForCompare(scope, payout, report);
  const drain = async () => {
    // Let both queued provider replies finish before switching the RPC fixture.
    for (let turn = 0; turn < 3; turn++) await setImmediate();
  };
  for (const [label, mode, read] of [
    ["strict output when both receipts are unavailable", "receipts", strict],
    ["partial output when both receipts are unavailable", "receipts", partial],
    ["strict output when neither canonical block can be read", "blocks", strict],
    ["partial output when the report block cannot be authenticated", "partial-block", partial],
  ] as const) {
    await t.test(label, async () => {
      fault = mode;
      try {
        await assert.rejects(read(), { status: 503, retryAfter: 61 });
      } finally {
        await drain();
      }
    });
  }

  fault = "rejected";
  await assert.rejects(strict(), { status: 422, message: "The Polygon transaction did not succeed.", retryAfter: undefined });
  assert.equal(rejectedReportReadFinished, false);
  await drain();

  fault = "missing-report";
  await assert.rejects(partial(), { status: 503, retryAfter: undefined });

  fault = "partial";
  assert.deepEqual(await partial(), {
    polymarket: { condition: capture.receipt.polymarket.condition, slug: capture.receipt.polymarket.slug },
    evidence: null, retryAfter: 61,
  });

  fault = undefined;
  const recovered = await strict();
  assert.equal(recovered.evidence?.outcome, capture.receipt.polymarket.outcome);
  assert.deepEqual(recovered.evidence?.records, capture.receipt.polymarket.proofs);
  assert.deepEqual(await partial(), recovered);
});

test("keeps a reserve Polygon retry hint when the preferred provider has pending finality", async t => {
  const url = new URL(capture.path, "http://localhost");
  const [,, report, payout] = url.searchParams.get("receipt")!.split(",");
  const key = (method: string, value: unknown) => JSON.stringify([method, value]);
  const recorded = new Map(capture.captured.map(entry => [key(entry.method, entry.param), entry.result]));
  const payoutReceipt = recorded.get(key("eth_getTransactionReceipt", payout));
  const reportReceipt = recorded.get(key("eth_getTransactionReceipt", report));
  assert(payoutReceipt && typeof payoutReceipt === "object" && "blockNumber" in payoutReceipt && typeof payoutReceipt.blockNumber === "string");
  assert(reportReceipt && typeof reportReceipt === "object" && "blockNumber" in reportReceipt && typeof reportReceipt.blockNumber === "string");
  const priorHead = hex(BigInt(payoutReceipt.blockNumber) - 1n);
  let fault: "head" | "block" = "head";
  let reserve: "limited" | "healthy" | "pending" = "limited";
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(input));
    const { id, method, params } = JSON.parse(String(init?.body));
    const value = params[0];
    const found = recorded.get(key(method, value));
    assert.notEqual(found, undefined, `Unexpected ${method}`);
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const target = fault === "head" ? "finalized" : reportReceipt.blockNumber;
    if (method === "eth_getBlockByNumber" && value === target) {
      reads.push(hostname);
      if (hostname === "polygon-bor-rpc.publicnode.com" && reserve === "limited") {
        return new Response(null, { status: 429, headers: { "Retry-After": "61" } });
      }
      if (hostname === "polygon.drpc.org" || reserve === "pending") {
        return reply(fault === "head" ? { number: priorHead } : { ...(found as object), transactions: [] });
      }
    }
    return reply(found);
  });
  const reply = () => readForecastReceipt(new Request(url));
  const assertProviders = () => assert.deepEqual(reads, ["polygon.drpc.org", "polygon-bor-rpc.publicnode.com"]);

  for (const phase of ["head", "block"] as const) {
    await t.test(phase, async () => {
      fault = phase;
      reserve = "limited";
      reads.length = 0;
      const limited = await reply();
      assert.equal(limited.status, 503);
      assert.equal(limited.headers.get("Retry-After"), "61");
      assert.deepEqual(Object.keys(await limited.json()), ["error"]);
      assertProviders();

      reserve = "healthy";
      reads.length = 0;
      const recovered = await reply();
      assert.equal(recovered.status, 200);
      assert.equal(recovered.headers.get("Retry-After"), null);
      assert.deepEqual(await recovered.json(), capture.receipt);
      assertProviders();

      reserve = "pending";
      reads.length = 0;
      const pending = await reply();
      assert.equal(pending.status, 503);
      assert.equal(pending.headers.get("Retry-After"), null);
      assert.deepEqual(Object.keys(await pending.json()), ["error"]);
      assertProviders();
    });
  }
});
