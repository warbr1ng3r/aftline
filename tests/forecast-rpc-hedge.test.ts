import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { SolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR } from "@solana/kit";
import { fromRpc } from "../lib/forecast-market";
import { replayPolymarket } from "../lib/forecast-receipt";
import { ReviewError } from "../lib/review-error";
import capture from "./fixtures/forecast-receipt-concurrency.json" with { type: "json" };

const primary = "primary";
const reserve = "reserve";
// Tens of milliseconds on real timers stand in for the 2 500 ms bound.
const bound = 40;
const hedged = { hedgeMs: bound };
// No test waits that long: whatever must move on at once settles long before it.
const distant = { hedgeMs: 60_000 };
const unhedged = { hedgeMs: bound, hedge: false };
// Node counts a timer's whole milliseconds from the start of its event-loop turn, so a real timer fires up to a few early.
const slack = 10;
const unavailable = (network: string) => `${network} evidence is temporarily unavailable from the public RPC endpoints.`;
const notAtSlot = (retryAfter?: number) =>
  new ReviewError(503, "The transaction is not available at the expected finalized slot.", retryAfter);
// What the Solana client throws for an HTTP 429 with a Retry-After header.
const limited = (seconds: number) => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
  statusCode: 429, headers: new Headers({ "retry-after": String(seconds) }), message: "Too Many Requests",
});
// What a read's own timeout produces on either chain: neither client wraps the aborted fetch.
const timedOut = new DOMException("The operation was aborted due to timeout", "TimeoutError");

type Answer<T> = () => Promise<T>;

// One scripted answer per RPC. Every read is recorded with its offset from the first one.
function script<T>(answers: Record<string, Answer<T>>) {
  const calls: { rpc: string; after: number }[] = [];
  const started = performance.now();
  return {
    calls,
    read: async (rpc: string): Promise<T> => {
      calls.push({ rpc, after: performance.now() - started });
      return answers[rpc]();
    },
  };
}
const asked = (calls: { rpc: string; after: number }[]) => Object.fromEntries(calls.map(({ rpc, after }) => [rpc, after]));
const answered = <T>(value: T): Answer<T> => async () => value;
const failed = (error: unknown): Answer<never> => async () => { throw error; };
// Answers, or fails, on a real timer `ms` later: a slow RPC, or one whose own timeout ends it.
const delayed = <T>(ms: number, value: T): Answer<T> => async () => { await sleep(ms); return value; };
const failedAfter = (ms: number, error: unknown): Answer<never> => async () => { await sleep(ms); throw error; };
// Never answers until released, like an RPC that accepts a connection and drops the request.
function silent() {
  const release = Promise.withResolvers<unknown>();
  return { answer: (): Promise<unknown> => release.promise, release };
}

// The real timers stay in place; each one the hedge asks for is recorded, with what stays pending.
function trackedTimers(t: TestContext) {
  const pending = new Set<ReturnType<typeof setTimeout>>();
  const delays: number[] = [];
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", (callback: () => void, ms?: number) => {
    const handle = schedule(() => { pending.delete(handle); callback(); }, ms);
    delays.push(ms ?? 0);
    pending.add(handle);
    return handle;
  });
  t.mock.method(globalThis, "clearTimeout", (handle: ReturnType<typeof setTimeout>) => {
    pending.delete(handle);
    cancel(handle);
  });
  return { pending, delays };
}

test("reads a fast first RPC once and returns its answer without asking the second", async t => {
  const timers = trackedTimers(t);
  const value = { settled: true };
  const { read, calls } = script<unknown>({ [primary]: answered(value), [reserve]: answered("reserve answer") });
  assert.equal(await fromRpc([primary, reserve], read, "Solana", undefined, hedged), value);
  assert.deepEqual(calls.map(call => call.rpc), [primary]);
  assert.equal(timers.pending.size, 0, "no timer is left behind once the read answered");
});

test("starts the second RPC once the first has not answered within the bound, and uses its answer", { timeout: 5_000 },
  async () => {
    const first = silent();
    const { read, calls } = script({ [primary]: first.answer, [reserve]: answered("reserve answer") });
    assert.equal(await fromRpc([primary, reserve], read, "Solana", undefined, hedged), "reserve answer");
    assert.deepEqual(calls.map(call => call.rpc), [primary, reserve]);
    const offsets = asked(calls);
    assert.ok(offsets[reserve] - offsets[primary] >= bound - slack, "the second RPC starts no earlier than the bound");
  });

test("moves to the second RPC at once on a pending first answer, without waiting for the bound", { timeout: 5_000 },
  async () => {
    const { read, calls } = script({ [primary]: answered({ settled: false }), [reserve]: answered({ settled: true }) });
    const unsettled = (account: { settled: boolean }) => !account.settled;
    assert.deepEqual(await fromRpc([primary, reserve], read, "Solana", unsettled, distant), { settled: true });
    assert.deepEqual(calls.map(call => call.rpc), [primary, reserve]);
  });

test("moves to the second RPC at once on a failing first answer, without waiting for the bound", { timeout: 5_000 },
  async () => {
    const { read, calls } = script({ [primary]: failed(notAtSlot()), [reserve]: answered("reserve answer") });
    assert.equal(await fromRpc([primary, reserve], read, "Solana", undefined, distant), "reserve answer");
    assert.deepEqual(calls.map(call => call.rpc), [primary, reserve]);
  });

test("reports every RPC failing after its own timeout with the same message and the strongest retry hint", async () => {
  for (const [first, second, hint] of [
    [notAtSlot(61), limited(37), 61],
    [notAtSlot(23), limited(37), 37],
    [notAtSlot(), timedOut, undefined],
  ] as const) {
    const { read, calls } = script({ [primary]: failedAfter(5 * bound, first), [reserve]: failedAfter(5 * bound, second) });
    const started = performance.now();
    const expected = { status: 503, message: unavailable("Solana"), retryAfter: undefined };
    await assert.rejects(fromRpc([primary, reserve], read, "Solana", undefined, hedged), hint === undefined ? expected : {
      ...expected, message: `${unavailable("Solana")} Try again in ${hint} seconds.`, retryAfter: hint,
    });
    assert.deepEqual(calls.map(call => call.rpc), [primary, reserve]);
    assert.ok(performance.now() - started >= 5 * bound - slack, "nothing is reported before every RPC has answered");
  }
});

test("returns a slow first answer although the second RPC, started by the hedge, fails meanwhile", async () => {
  const { read, calls } = script({
    [primary]: delayed(3 * bound, "slow answer"),
    [reserve]: failed(new ReviewError(503, "Polygon RPC refused the request.", 37)),
  });
  assert.equal(await fromRpc([primary, reserve], read, "Polygon", undefined, hedged), "slow answer");
  assert.deepEqual(calls.map(call => call.rpc), [primary, reserve]);
});

test("returns a slow pending first answer although the second RPC fails meanwhile", async () => {
  const unsettledAccount = { settled: false };
  const { read } = script({ [primary]: delayed(3 * bound, unsettledAccount), [reserve]: failed(notAtSlot()) });
  const unsettled = (account: { settled: boolean }) => !account.settled;
  assert.equal(await fromRpc([primary, reserve], read, "Solana", unsettled, hedged), unsettledAccount);
});

test("returns the first RPC's pending answer when both are pending, even though the second answered first", async () => {
  const first = { settled: false };
  const { read, calls } = script({ [primary]: delayed(2 * bound, first), [reserve]: answered({ settled: false }) });
  assert.equal(await fromRpc([primary, reserve], read, "Solana", () => true, hedged), first);
  assert.deepEqual(calls.map(call => call.rpc), [primary, reserve]);
});

test("throws a ReviewError under 500 from the first RPC at once, before the bound has passed", { timeout: 5_000 },
  async () => {
    const rejected = new ReviewError(422, "The Solana transaction did not finalize successfully.");
    const { read, calls } = script({ [primary]: failed(rejected), [reserve]: answered("reserve answer") });
    await assert.rejects(fromRpc([primary, reserve], read, "Solana", undefined, distant), error => error === rejected);
    assert.deepEqual(calls.map(call => call.rpc), [primary]);
  });

test("throws a ReviewError under 500 from a hedged first RPC while the second is still unanswered", { timeout: 5_000 },
  async () => {
    const first = silent();
    const reserveAsked = Promise.withResolvers<void>();
    const calls: string[] = [];
    const read = async (rpc: string) => {
      calls.push(rpc);
      if (rpc === reserve) reserveAsked.resolve();
      return rpc === primary ? first.answer() : new Promise<never>(() => {});
    };
    const rejected = new ReviewError(422, "The Solana transaction did not finalize successfully.");
    const reading = fromRpc([primary, reserve], read, "Solana", undefined, hedged);
    await reserveAsked.promise;
    first.release.reject(rejected);
    await assert.rejects(reading, error => error === rejected);
    assert.deepEqual(calls, [primary, reserve]);
  });

test("ignores the abandoned read's later rejection without an unhandled rejection", { timeout: 5_000 }, async t => {
  const unhandled: unknown[] = [];
  const record = (error: unknown) => { unhandled.push(error); };
  process.on("unhandledRejection", record);
  t.after(() => { process.off("unhandledRejection", record); });
  for (const late of [new Error("The connection was dropped"), new ReviewError(422, "Rejected after its read was abandoned")]) {
    const first = silent();
    const { read } = script({ [primary]: first.answer, [reserve]: answered("reserve answer") });
    assert.equal(await fromRpc([primary, reserve], read, "Solana", undefined, hedged), "reserve answer");
    first.release.reject(late);
    // Node reports an unhandled rejection once the microtask queue has drained.
    await setImmediate();
    assert.deepEqual(unhandled, []);
  }
});

test("reads a single RPC as before: its answer, its pending answer, or its failure once its own timeout ended it",
  async () => {
    const value = { settled: false };
    let answer: Answer<{ settled: boolean }> = answered(value);
    const calls: string[] = [];
    const read = async (rpc: string) => { calls.push(rpc); return answer(); };
    const unsettled = (account: { settled: boolean }) => !account.settled;
    assert.equal(await fromRpc([primary], read, "Polygon", undefined, hedged), value);
    // A pending answer is the only one there is, so it is returned.
    assert.equal(await fromRpc([primary], read, "Polygon", unsettled, hedged), value);
    answer = failed(new ReviewError(503, "Polygon RPC refused the request.", 19));
    await assert.rejects(fromRpc([primary], read, "Polygon", undefined, hedged), {
      status: 503, message: `${unavailable("Polygon")} Try again in 19 seconds.`, retryAfter: 19,
    });
    // Nothing is left to fall back to, so a silent RPC is awaited until its own timeout ends it.
    answer = failedAfter(5 * bound, timedOut);
    const started = performance.now();
    await assert.rejects(fromRpc([primary], read, "Polygon", undefined, hedged), {
      status: 503, message: unavailable("Polygon"), retryAfter: undefined,
    });
    assert.ok(performance.now() - started >= 5 * bound - slack, "the bound does not end a read that has no fallback");
    assert.deepEqual(calls, [primary, primary, primary, primary]);
  });

test("starts each further RPC one bound after the previous one, even when an abandoned one answers meanwhile",
  { timeout: 5_000 }, async t => {
    // A longer bound leaves the first RPC's failure well inside the second's, even on a busy machine.
    const chain = { hedgeMs: 100 };
    const timers = trackedTimers(t);
    const third = "third";
    const { read, calls } = script<unknown>({
      [primary]: failedAfter(1.5 * chain.hedgeMs, notAtSlot()), [reserve]: silent().answer, [third]: answered("third answer"),
    });
    assert.equal(await fromRpc([primary, reserve, third], read, "Solana", undefined, chain), "third answer");
    const offsets = asked(calls);
    assert.deepEqual(calls.map(call => call.rpc), [primary, reserve, third]);
    assert.ok(offsets[reserve] - offsets[primary] >= chain.hedgeMs - slack, "the second RPC starts one bound after the first");
    assert.ok(offsets[third] - offsets[reserve] >= chain.hedgeMs - slack, "the third RPC starts one bound after the second");
    // The first RPC's failure re-armed the second's bound with what remained of it, not with a fresh bound.
    assert.equal(timers.delays.length, 3);
    assert.ok(timers.delays[2] > 0 && timers.delays[2] < timers.delays[1]);
  });

test("keeps the former order for a read opted out of the hedge: the second RPC waits for the first to settle",
  { timeout: 5_000 }, async t => {
    const timers = trackedTimers(t);
    const first = silent();
    const { read, calls } = script<unknown>({ [primary]: first.answer, [reserve]: answered("reserve answer") });
    let settled = false;
    const reading = fromRpc([primary, reserve], read, "Solana", undefined, unhedged);
    reading.then(() => { settled = true; }, () => { settled = true; });
    await sleep(5 * bound);
    assert.equal(settled, false, "a silent first RPC is still awaited once its bound has passed");
    assert.deepEqual(calls.map(call => call.rpc), [primary]);
    assert.deepEqual(timers.delays, [], "the opt-out arms no timer");
    first.release.reject(notAtSlot());
    assert.equal(await reading, "reserve answer");
    assert.deepEqual(calls.map(call => call.rpc), [primary, reserve]);
  });

test("returns the first pending answer, or the same 503 with the strongest hint, for a read opted out of the hedge",
  { timeout: 5_000 }, async () => {
    const pending = { settled: false };
    const { read } = script({ [primary]: answered(pending), [reserve]: answered({ settled: false }) });
    const unsettled = (account: { settled: boolean }) => !account.settled;
    assert.equal(await fromRpc([primary, reserve], read, "Solana", unsettled, { hedge: false }), pending);
    // The first RPC fails only once its own timeout ends it; the second is asked afterwards.
    const { read: failing, calls } = script({
      [primary]: failedAfter(2 * bound, notAtSlot(23)), [reserve]: failed(limited(37)),
    });
    await assert.rejects(fromRpc([primary, reserve], failing, "Solana", undefined, unhedged), {
      status: 503, message: `${unavailable("Solana")} Try again in 37 seconds.`, retryAfter: 37,
    });
    const offsets = asked(calls);
    assert.ok(offsets[reserve] - offsets[primary] >= 2 * bound - slack, "the second RPC waits for the first to fail");
  });

// A fresh Polymarket import ends by searching the report log unless the report transaction is supplied. That search
// is opted out of the hedge because an ambiguous answer must come from the first endpoint asked. It is read through
// the import itself, with the clock mocked as tests/forecast-archive-fallback.test.ts mocks it; every other read
// answers at once from the capture.
test("asks a reserve for the report log only once the first Polygon RPC has failed, and at once when it fails fast",
  { timeout: 5_000 }, async t => {
    const { window, polymarket } = capture.receipt;
    const primary = "polygon.drpc.org";
    const reserve = "polygon-bor-rpc.publicnode.com";
    const binary = "0x1000008dd9001b968442c1000017eae6e0da00ba";
    const [,, report, payout] = new URL(capture.path, "http://localhost").searchParams.get("receipt")!.split(",");
    const key = (method: string, value: unknown) => JSON.stringify([method, value]);
    const records = new Map(capture.captured.map(entry => [key(entry.method, entry.param), entry.result]));
    const logsOf = (id: string) => {
      const receipt = records.get(key("eth_getTransactionReceipt", id));
      assert(receipt && typeof receipt === "object" && "logs" in receipt && Array.isArray(receipt.logs));
      return receipt.logs;
    };
    let stall = true;
    let reached = Promise.withResolvers<void>();
    let release = Promise.withResolvers<void>();
    const reportReads: string[] = [];
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
      const { hostname } = new URL(String(input));
      if (hostname === "data-api.polymarket.com") return Response.json({ data: [] });
      assert(hostname === primary || hostname === reserve, `Unexpected ${hostname}`);
      const { id, method, params } = JSON.parse(String(init?.body));
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      const [target] = params;
      if (method === "eth_getLogs" && target.address === binary) return reply(logsOf(payout));
      if (method === "eth_getLogs") {
        // The report log: the first endpoint refuses the request, at once or once released after a stall.
        reportReads.push(hostname);
        if (hostname === reserve) return reply(logsOf(report));
        reached.resolve();
        if (stall) await release.promise;
        return new Response(null, { status: 503 });
      }
      if (method === "eth_call" && target.to === binary) return reply(`0x${"0".repeat(63)}1`);
      const record = records.get(key(method, target));
      assert.notEqual(record, undefined, `Unexpected ${hostname} ${method}`);
      return reply(record);
    });

    for (const stalls of [true, false]) {
      stall = stalls;
      reportReads.length = 0;
      reached = Promise.withResolvers<void>();
      release = Promise.withResolvers<void>();
      let state = "pending";
      const importing = replayPolymarket({ ...window, polymarket });
      importing.then(() => { state = "fulfilled"; }, () => { state = "rejected"; });
      if (stalls) {
        await reached.promise;
        // Well past the bound of a hedged read, the first endpoint is still awaited alone.
        t.mock.timers.tick(3_000);
        await setImmediate();
        assert.deepEqual(reportReads, [primary], "no reserve is asked while the first endpoint has not failed");
        assert.equal(state, "pending");
        release.resolve();
      }
      const evidence = await importing;
      assert(evidence, "the import finds the payout");
      assert.deepEqual(reportReads, [primary, reserve]);
      assert.deepEqual({ outcome: evidence.outcome, records: evidence.records },
        { outcome: polymarket.outcome, records: polymarket.proofs });
    }
  });

// The primary Polygon RPC of a free plan refuses an eth_getLogs range of more than 100 blocks with HTTP 400 (measured
// on 2026-12-06: 101 blocks answered, 102 refused). With the reserve down too, a card that pins no report would wait
// forever; the search then asks the primary in slices. Read through the import with the payout transaction supplied,
// so that only the report search runs; every other read answers at once from the capture.
test("finds the report log through a Polygon RPC that refuses wide ranges while the other one is down", async t => {
  const { window, polymarket } = capture.receipt;
  const primary = "polygon.drpc.org";
  const reserve = "polygon-bor-rpc.publicnode.com";
  const binary = "0x1000008dd9001b968442c1000017eae6e0da00ba";
  const [,, report, payout] = new URL(capture.path, "http://localhost").searchParams.get("receipt")!.split(",");
  const key = (method: string, value: unknown) => JSON.stringify([method, value]);
  const records = new Map(capture.captured.map(entry => [key(entry.method, entry.param), entry.result]));
  const logsOf = (id: string): { blockNumber: string }[] => {
    const receipt = records.get(key("eth_getTransactionReceipt", id));
    assert(receipt && typeof receipt === "object" && "logs" in receipt && Array.isArray(receipt.logs));
    const { logs, blockNumber } = receipt as { logs: object[]; blockNumber: string };
    // The capture holds the logs as a transaction receipt lists them; an answer to a log query adds its block.
    return logs.map(log => ({ ...log, blockNumber }));
  };
  const spans: bigint[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(input));
    if (hostname === "data-api.polymarket.com") return Response.json({ data: [] });
    assert(hostname === primary || hostname === reserve, `Unexpected ${hostname}`);
    if (hostname === reserve) return new Response(null, { status: 503 });
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const [target] = params;
    if (method === "eth_getLogs") {
      const span = BigInt(target.toBlock) - BigInt(target.fromBlock);
      spans.push(span);
      if (span > 99n) return new Response(null, { status: 400 });
      // The endpoint answers each slice with the logs of that slice alone.
      const blockOf = (log: { blockNumber: string }) => BigInt(log.blockNumber);
      return reply(logsOf(target.address === binary ? payout : report)
        .filter(log => BigInt(target.fromBlock) <= blockOf(log) && blockOf(log) <= BigInt(target.toBlock)));
    }
    if (method === "eth_call" && target.to === binary) return reply(`0x${"0".repeat(63)}1`);
    const record = records.get(key(method, target));
    assert.notEqual(record, undefined, `Unexpected ${hostname} ${method}`);
    return reply(record);
  });

  const evidence = await replayPolymarket({ ...window, polymarket }, payout);
  assert(evidence, "the import finds the report");
  assert.deepEqual({ outcome: evidence.outcome, records: evidence.records },
    { outcome: polymarket.outcome, records: polymarket.proofs });
  assert.deepEqual(spans, [128n, 63n, 63n, 0n], "the refused range of 129 blocks is asked as three slices");
});
