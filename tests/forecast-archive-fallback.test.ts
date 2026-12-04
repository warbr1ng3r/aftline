import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { replayPolymarket } from "../lib/forecast-receipt";
import capture from "./fixtures/forecast-receipt-concurrency.json" with { type: "json" };

test("recovers an old exact payout when a necessary historical Polygon read stalls", async t => {
  const { window, polymarket } = capture.receipt;
  const scope = { ...window, polymarket };
  const primary = "polygon.drpc.org";
  const reserve = "polygon-bor-rpc.publicnode.com";
  const archiveReserve = "tenderly.rpc.polygon.community";
  const binary = "0x1000008dd9001b968442c1000017eae6e0da00ba";
  const [,, report, payout] = new URL(capture.path, "http://localhost").searchParams.get("receipt")!.split(",");
  const key = (method: string, value: unknown) => JSON.stringify([method, value]);
  const records = new Map(capture.captured.map(entry => [key(entry.method, entry.param), entry.result]));
  const payoutReceipt = records.get(key("eth_getTransactionReceipt", payout));
  const priceReceipt = records.get(key("eth_getTransactionReceipt", report));
  assert(payoutReceipt && typeof payoutReceipt === "object" && "blockNumber" in payoutReceipt && typeof payoutReceipt.blockNumber === "string" &&
    "logs" in payoutReceipt && Array.isArray(payoutReceipt.logs));
  assert(priceReceipt && typeof priceReceipt === "object" && "logs" in priceReceipt);
  const height = BigInt(payoutReceipt.blockNumber);
  // A later authentic finalized head from the independently checked 15:15–15:30 run.
  const head = 98_461_836n;
  const positiveProbe = "0x5de238c";
  const zeroProbe = "0x5de158c";
  const nextProbe = "0x5de1b8c";
  assert(head - height > 256n && BigInt(zeroProbe) < height && BigInt(positiveProbe) >= height);
  const hex = (height: bigint) => "0x" + height.toString(16);
  const exponentialProbe = hex(head - 256n);
  const word = (value: number) => "0x" + value.toString(16).padStart(64, "0");
  const timeout = AbortSignal.timeout;
  let budget = new AbortController();
  let primaryStalled = Promise.withResolvers<void>();
  let resumePrimary = Promise.withResolvers<void>();
  let failure: "none" | "fast-fallback" | "archive-state" | "slow-state" | "archive-log" | "foreign-log" |
    "binary-positive" | "binary-zero" | "binary-two-stalls" | "binary-malformed" | "binary-throttled" |
    "exponential-positive" | "exponential-then-binary" | "exponential-malformed" = "none";
  let stalledProbe: string | undefined;
  let receiptReads = 0;
  const events: Array<{ host: string; phase: string; at?: string }> = [];

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => milliseconds === 5_000 ? budget.signal : timeout(milliseconds));
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(input));
    if (hostname === "data-api.polymarket.com") return failure === "binary-throttled"
      ? new Response(null, { status: 429, headers: { "Retry-After": "23" } }) : Response.json({ data: [] });
    assert(hostname === primary || hostname === reserve || hostname === archiveReserve);
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const [target, tag] = params;
    if (hostname === archiveReserve) {
      assert.equal(method, "eth_call");
      assert.equal(target.to, binary);
      assert.match(tag, /^0x[0-9a-f]+$/);
    }

    async function stall(shouldStall: boolean) {
      if (!shouldStall || hostname !== primary) return;
      assert(init?.signal && !init.signal.aborted);
      const signal = init.signal;
      primaryStalled.resolve();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
    }

    if (method === "eth_getBlockByNumber" && target === "finalized") {
      events.push({ host: hostname, phase: "head" });
      return reply({ number: hex(head), hash: "0x380a684a0ed98cad02a06dd158a6e7ea7df572e963f0a21b845b488ca832caf3", transactions: [] });
    }
    if (method === "eth_call" && target.to === binary) {
      assert.equal(target.data, "0x8b005065" + polymarket.condition.slice(2));
      if (tag === "finalized") return reply(word(1));
      events.push({ host: hostname, phase: "archive-state", at: tag });
      if (failure === "fast-fallback" && hostname === primary && (tag === hex(head) || tag === hex(head - 256n))) {
        return new Response(null, { status: 503 });
      }
      if (tag === hex(head)) {
        if (failure === "slow-state") {
          if (hostname !== primary) return reply(word(0));
          primaryStalled.resolve();
          await resumePrimary.promise;
        }
        await stall(failure === "archive-state");
      }
      if (tag === stalledProbe) {
        if (hostname !== primary) {
          if (failure === "binary-malformed" || failure === "exponential-malformed") return reply(word(2));
          if (failure === "binary-throttled") return new Response(null, { status: 429, headers: { "Retry-After": "61" } });
        }
        await stall(true);
      }
      await stall((failure === "binary-two-stalls" && tag === nextProbe) ||
        (failure === "exponential-then-binary" && tag === positiveProbe));
      return reply(word(BigInt(tag) >= height ? 1 : 0));
    }
    if (method === "eth_getLogs" && target.address === binary) {
      assert.equal(target.topics[1], polymarket.condition);
      const from = BigInt(target.fromBlock);
      const to = BigInt(target.toBlock);
      if (from > height || to < height) {
        events.push({ host: hostname, phase: "recent-empty" });
        return reply([]);
      }
      assert(to - from <= 64n);
      events.push({ host: hostname, phase: "archive-log", at: target.fromBlock + "–" + target.toBlock });
      if (failure === "fast-fallback" && hostname === primary) return new Response(null, { status: 503 });
      if (failure === "foreign-log" && hostname === primary) {
        primaryStalled.resolve();
        await resumePrimary.promise;
        return reply(payoutReceipt.logs.map(log => ({ ...log, topics: [log.topics[0], "0x" + "a".repeat(64)] })));
      }
      await stall(failure === "archive-log");
      return reply(payoutReceipt.logs);
    }
    if (method === "eth_getLogs") return reply(priceReceipt.logs);
    if (method === "eth_getTransactionReceipt") receiptReads++;
    const record = records.get(key(method, target));
    assert.notEqual(record, undefined, `Unexpected ${hostname} ${method}`);
    return reply(record);
  });

  for (const phase of ["none", "fast-fallback", "archive-state", "slow-state", "archive-log", "foreign-log",
    "binary-positive", "binary-zero", "binary-two-stalls", "binary-malformed", "binary-throttled",
    "exponential-positive", "exponential-then-binary", "exponential-malformed"] as const) {
    await t.test(phase, async () => {
      failure = phase;
      stalledProbe = phase.startsWith("exponential-") ? exponentialProbe :
        phase.startsWith("binary-") ? (phase === "binary-zero" ? zeroProbe : positiveProbe) : undefined;
      const twice = phase === "binary-two-stalls" || phase === "exponential-then-binary";
      const unavailable = twice || phase.endsWith("-malformed") || phase === "binary-throttled";
      events.length = 0;
      receiptReads = 0;
      budget = new AbortController();
      primaryStalled = Promise.withResolvers<void>();
      resumePrimary = Promise.withResolvers<void>();
      const proof = replayPolymarket(scope);
      let finished = false;
      const settled = Promise.allSettled([proof]).then(result => { finished = true; return result; });
      if (phase !== "none" && phase !== "fast-fallback") {
        await primaryStalled.promise;
        t.mock.timers.tick(stalledProbe ? 1_000 : 4_000);
        await setImmediate();
        if (twice) {
          t.mock.timers.tick(1_000);
          await setImmediate();
        }
        if (unavailable) assert.equal(finished, false);
        if (phase === "slow-state" || phase === "foreign-log") {
          assert.equal(finished, false);
          resumePrimary.resolve();
        } else {
          budget.abort(new DOMException("Shared search deadline", "TimeoutError"));
          if (phase === "archive-state" || (stalledProbe && !unavailable)) {
            assert(finished, "the search needs time for the rest of the binary probes");
          }
        }
      }
      const [result] = await settled;
      if (phase === "none") {
        t.mock.timers.tick(1_000);
        await setImmediate();
      }
      assert.deepEqual(events.filter(event => event.phase === "recent-empty").map(event => event.host), [primary, reserve]);
      assert(events.length - 1 <= 24);
      if (phase === "none") assert.equal(events.length - 1, 18);
      if (phase === "exponential-positive") assert.equal(events.length - 1, 19);
      const fallbackReads = events.filter(event => event.phase.startsWith("archive-") && event.host !== primary);
      for (const event of fallbackReads) assert.equal(event.host, event.phase === "archive-state" ? archiveReserve : reserve);
      if (stalledProbe) assert.deepEqual(fallbackReads, [{ host: archiveReserve, phase: "archive-state", at: stalledProbe }]);
      if (phase === "fast-fallback") {
        assert.deepEqual(fallbackReads.filter(event => event.phase === "archive-state").map(event => event.at), [hex(head), hex(head - 256n)]);
      }
      if (unavailable) {
        assert.equal(result.status, "rejected");
        assert.equal(result.reason.status, 503);
        assert.equal(result.reason.retryAfter, phase === "binary-throttled" ? 61 : undefined);
        assert.equal(receiptReads, 0);
        const specified = phase === "binary-two-stalls" ? nextProbe : phase === "exponential-then-binary" ? positiveProbe : stalledProbe;
        assert.equal(events.at(-1)?.at, specified);
        return;
      }
      if (phase === "foreign-log") {
        assert.equal(result.status, "rejected");
        assert.equal(result.reason.status, 422);
        assert(events.some(event => event.phase === "archive-log" && event.host === reserve));
        return;
      }
      if (result.status === "rejected") {
        assert.fail(JSON.stringify({ received: result.reason.status, trace: events }));
      }
      assert.equal(result.value?.outcome, polymarket.outcome);
      assert.deepEqual(result.value?.records, polymarket.proofs);
      const expectedReserve = phase === "fast-fallback" ? ["archive-state", "archive-state", "archive-log"] :
        phase === "none" ? [] : [phase === "slow-state" || stalledProbe ? "archive-state" : phase];
      assert.deepEqual(fallbackReads.map(event => event.phase), expectedReserve);
    });
  }
});
