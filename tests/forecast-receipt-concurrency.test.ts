import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { address } from "@solana/kit";
import { GET } from "../app/api/forecast/receipt/route";
import { replayJupiter, replayPinnedPolymarketForCompare } from "../lib/forecast-receipt";
import fixture from "./fixtures/forecast-receipt-concurrency.json" with { type: "json" };

// Finalized records from the December 4 06:30–06:45 UTC live check, limited to verifier fields.
const url = new URL(fixture.path, "http://localhost");
const pins = url.searchParams.get("receipt")!.split(",");
const [opening, closing] = pins;
const captureKey = (method: string, param: unknown) => JSON.stringify([method, param]);
const records = new Map(fixture.captured.map(({ method, param, result }) => [captureKey(method, param), result]));

function holdFirstClosingRead(limitOverlap = false) {
  return { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), calls: 0, limitOverlap };
}

test("shares identical in-flight receipt verification and independently checks a new request", { timeout: 5_000 }, async t => {
  t.mock.method(Date, "now", () => (fixture.receipt.window.closesAt + 120) * 1_000);
  let gate: ReturnType<typeof holdFirstClosingRead> | undefined = holdFirstClosingRead(true);
  let limited = false;
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, options?: RequestInit) => {
    const { hostname } = new URL(input instanceof Request ? input.url : input);
    if (!["api.mainnet-beta.solana.com", "polygon-bor-rpc.publicnode.com"].includes(hostname)) {
      return new Response(null, { status: 503 });
    }
    const { id, method, params } = JSON.parse(String(options?.body));
    const param = params[0];
    if (method === "getTransaction") {
      reads.push(param);
      if (param === closing) {
        const active = gate;
        if (limited || (active && ++active.calls > 1 && active.limitOverlap)) {
          return new Response(null, { status: 429, headers: { "Retry-After": "10" } });
        }
        if (active?.calls === 1) {
          active.entered.resolve();
          await active.release.promise;
        }
      }
    }
    const result = records.get(captureKey(method, param));
    return result === undefined ? new Response(null, { status: 503 }) : Response.json({ jsonrpc: "2.0", id, result });
  });

  const original = GET(new Request(url));
  await gate.entered.promise;
  const overlapping = GET(new Request(url));
  await setImmediate();
  gate.release.resolve();
  const responses = await Promise.all([original, overlapping]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.notEqual(responses[0], responses[1]);
  for (const response of responses) {
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), fixture.receipt);
  }
  assert.deepEqual(reads, [closing, opening]);

  gate = undefined;
  limited = true;
  const offline = await GET(new Request(url));
  assert.equal(offline.status, 503);
  assert.equal(offline.headers.get("Cache-Control"), "no-store");
  limited = false;
  const recovered = await GET(new Request(url));
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), fixture.receipt);
  assert.deepEqual(reads, [closing, opening, closing, closing, opening]);

  gate = holdFirstClosingRead();
  const verified = GET(new Request(url));
  await gate.entered.promise;
  const foreignPins = new URL(url);
  foreignPins.searchParams.set("receipt", [opening, fixture.foreignClose, ...pins.slice(2)].join(","));
  const foreignMarket = new URL(url);
  foreignMarket.searchParams.set("market", `https://jup.ag/prediction/BISON-${fixture.foreignMarket}`);
  const duplicate = new URL(url);
  duplicate.searchParams.append("receipt", pins.join(","));
  const otherPins = GET(new Request(foreignPins));
  const otherMarket = GET(new Request(foreignMarket));
  assert.equal((await GET(new Request(duplicate))).status, 400);
  gate.release.resolve();
  const [trusted, rejectedPins, rejectedMarket] = await Promise.all([verified, otherPins, otherMarket]);
  assert.equal(trusted.status, 200);
  assert.equal(rejectedPins.status, 422);
  assert.equal(rejectedMarket.status, 422);
});

test("reuses a finalized Jupiter snapshot only if it includes the pinned settlement", async t => {
  const close = records.get(captureKey("getTransaction", closing));
  assert(close && typeof close === "object" && "slot" in close && typeof close.slot === "number");
  const closeSlot = close.slot;
  const account = records.get(captureKey("getAccountInfo", fixture.receipt.jupiter.market));
  assert(account && typeof account === "object" && "context" in account && account.context && account.value);
  const { context, value } = account;
  assert(context.slot > closeSlot);
  const bytes = Buffer.from(value.data[0], "base64");
  bytes.fill(0, 86, 102);
  bytes.fill(0, 592, 602);
  const unsettled = { ...value, data: [bytes.toString("base64"), "base64"] };
  let now = fixture.receipt.window.closesAt + 120;
  let unboundedSettled = true;
  let boundedSettled = true;
  let observedSlot: number | undefined = context.slot;
  let boundedSlot = context.slot;
  const requests: { method: string; minContextSlot?: number }[] = [];
  t.mock.method(Date, "now", () => now * 1_000);
  t.mock.method(globalThis, "fetch", async (_input: unknown, options?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(options?.body));
    const minContextSlot = method === "getAccountInfo" ? params[1]?.minContextSlot : undefined;
    requests.push({ method, minContextSlot });
    const preflight = minContextSlot === undefined;
    const result = method === "getAccountInfo"
      ? { context: { slot: preflight ? observedSlot : boundedSlot },
        value: (preflight ? unboundedSettled : boundedSettled) ? value : unsettled }
      : records.get(captureKey(method, params[0]));
    assert.notEqual(result, undefined, `Unexpected ${method} read`);
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const accountMinimums = () => requests.filter(({ method }) => method === "getAccountInfo").map(({ minContextSlot }) => minContextSlot);
  const verify = async (minimums: (number | undefined)[]) => {
    requests.length = 0;
    const response = await GET(new Request(url));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), fixture.receipt);
    assert.deepEqual(accountMinimums(), minimums);
  };

  await verify([undefined]);
  observedSlot = closeSlot;
  await verify([undefined]);
  observedSlot = closeSlot - 1;
  await verify([undefined, closeSlot]);
  observedSlot = undefined;
  await verify([undefined, closeSlot]);

  boundedSlot = closeSlot - 1;
  requests.length = 0;
  const stale = await GET(new Request(url));
  assert.equal(stale.status, 503);
  assert.deepEqual(Object.keys(await stale.json()), ["error"]);
  assert.deepEqual(accountMinimums(), [undefined, closeSlot, closeSlot]);

  now = fixture.receipt.window.closesAt - 1;
  requests.length = 0;
  const pending = await GET(new Request(url));
  assert.equal(pending.status, 202);
  assert.deepEqual(await pending.json(), { status: "pending" });
  assert.deepEqual(requests.map(({ method }) => method), ["getAccountInfo"]);

  now = fixture.receipt.window.closesAt + 120;
  boundedSlot = context.slot;
  unboundedSettled = false;
  for (const slot of [closeSlot - 1, closeSlot, context.slot]) {
    observedSlot = slot;
    await verify([undefined, undefined, closeSlot]);
  }

  boundedSettled = false;
  requests.length = 0;
  const unpublished = await GET(new Request(url));
  assert.equal(unpublished.status, 202);
  assert.deepEqual(await unpublished.json(), { status: "pending" });
  assert.deepEqual(accountMinimums(), [undefined, undefined, closeSlot, closeSlot]);
});

test("keeps Jupiter settlement backoff only on an exhausted closed-window read", async t => {
  const { window, jupiter } = fixture.receipt;
  const pair = { ...window, jupiter: { market: address(jupiter.market) } };
  const account = records.get(captureKey("getAccountInfo", jupiter.market));
  assert(account && typeof account === "object" && "context" in account && account.value);
  const bytes = Buffer.from(account.value.data[0], "base64");
  bytes.fill(0, 86, 102);
  bytes.fill(0, 592, 602);
  const pending = { ...account, value: { ...account.value, data: [bytes.toString("base64"), "base64"] } };
  const primary = "solana-rpc.publicnode.com", reserve = "api.mainnet-beta.solana.com";
  const requests: string[] = [];
  let backup: "pending" | "settled" | 429 | 503 = 429;
  let bounded: { provider: "settled" | 429; retryAfter?: string } | undefined;
  let hint = "45";
  let now = window.closesAt + 120;
  t.mock.method(Date, "now", () => now * 1_000);
  t.mock.method(globalThis, "fetch", async (input: unknown, options?: RequestInit) => {
    const { hostname } = new URL(String(input));
    const { id, method, params } = JSON.parse(String(options?.body));
    requests.push(`${method} ${hostname}`);
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "getAccountInfo") {
      assert.equal(params[0], jupiter.market);
      const minimum = params[1]?.minContextSlot;
      const reserveResponse = minimum === undefined ? undefined : bounded;
      const provider = reserveResponse?.provider ?? backup;
      if (hostname === primary || provider === "pending") return reply(pending);
      if (provider === "settled") return reply(account);
      return new Response(null, { status: provider, headers: { "Retry-After": reserveResponse?.retryAfter ?? hint } });
    }
    const result = records.get(captureKey(method, params[0]));
    assert.notEqual(result, undefined, `Unexpected ${method} read`);
    return reply(result);
  });
  const verify = () => GET(new Request(url));
  const accountReads = [`getAccountInfo ${primary}`, `getAccountInfo ${reserve}`];

  await t.test("live comparison replay", async () => {
    for (const status of [429, 503] as const) {
      backup = status;
      requests.length = 0;
      await assert.rejects(replayJupiter(pair), { status: 503, retryAfter: 45 });
      assert.deepEqual(requests, accountReads);
    }
  });

  await t.test("pinned JSON verification", async () => {
    for (const status of [429, 503] as const) {
      backup = status;
      requests.length = 0;
      const response = await verify();
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("Retry-After"), "45");
      assert.deepEqual(Object.keys(await response.json()), ["error"]);
      assert.deepEqual(requests.filter(request => request.startsWith("getAccountInfo")), [...accountReads, ...accountReads]);
    }
  });

  await t.test("uses the bootstrap hint only if bounded settlement verification also fails", async () => {
    backup = 429;
    hint = "73";
    bounded = { provider: 429, retryAfter: "12" };
    now = window.closesAt - 1;
    requests.length = 0;
    const pending = await verify();
    assert.equal(pending.status, 202);
    assert.equal(pending.headers.get("Retry-After"), null);
    assert.deepEqual(requests, accountReads);

    now = window.closesAt + 120;
    const unavailable = await verify();
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.get("Retry-After"), "73");

    bounded = { provider: "settled" };
    const recovered = await verify();
    assert.equal(recovered.status, 200);
    assert.equal(recovered.headers.get("Retry-After"), null);
    assert.deepEqual(await recovered.json(), fixture.receipt);
    bounded = undefined;
  });

  for (const [time, status, header] of [
    [window.closesAt - 1, 429, "45"], [window.closesAt + 120, "pending", "45"], [window.closesAt + 120, 503, "invalid"],
  ] as const) {
    now = time;
    backup = status;
    hint = header;
    requests.length = 0;
    assert.equal(await replayJupiter(pair), null);
    const response = await verify();
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("Retry-After"), null);
    assert.deepEqual(await response.json(), { status: "pending" });
    const accountPasses = time < window.closesAt ? 2 : 3;
    assert.equal(requests.filter(request => request.startsWith("getAccountInfo")).length, accountReads.length * accountPasses);
  }

  backup = "settled";
  const recovered = await verify();
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get("Retry-After"), null);
  assert.deepEqual(await recovered.json(), fixture.receipt);

  backup = 429;
  hint = "45";
  requests.length = 0;
  await assert.rejects(replayJupiter(pair, fixture.foreignClose), {
    status: 422, message: "This transaction belongs to a different Jupiter Forecast market.",
  });
  assert.deepEqual(requests, [`getTransaction ${primary}`]);
});

test("preserves Polygon retry hints on an unavailable receipt and report-only recovery", async t => {
  t.mock.method(Date, "now", () => (fixture.receipt.window.closesAt + 120) * 1_000);
  const [,, report, payout] = pins;
  const primary = "polygon.drpc.org", alternate = "polygon-bor-rpc.publicnode.com";
  const limits = new Map<string, string>([[primary, "23"], [alternate, "61"]]);
  let payoutOnly = false;
  let upstreamStatus = 429;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, options?: RequestInit) => {
    const { hostname } = new URL(input instanceof Request ? input.url : input);
    const { id, method, params } = JSON.parse(String(options?.body));
    const hint = limits.get(hostname);
    if (hint !== undefined && (!payoutOnly || method === "eth_getTransactionReceipt" && params[0] === payout)) {
      return new Response(null, { status: upstreamStatus, headers: { "Retry-After": hint } });
    }
    const result = records.get(captureKey(method, params[0]));
    assert.notEqual(result, undefined, `Unexpected ${method} read`);
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  for (const [status, first, second, expected] of [
    [429, "23", "61", "61"], [429, "-1", "0", "0"], [429, "-1", "invalid", null],
    [502, "23", "61", null], [503, "23", "61", "61"],
  ] as const) {
    upstreamStatus = status;
    limits.set(primary, first);
    limits.set(alternate, second);
    const response = await GET(new Request(url));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Retry-After"), expected);
    assert.deepEqual(Object.keys(await response.json()), ["error"]);
  }

  payoutOnly = true;
  limits.set(primary, "23");
  limits.set(alternate, "61");
  const partial = await replayPinnedPolymarketForCompare(fixture.receipt.window, payout, report);
  assert.equal(partial.polymarket.condition, fixture.receipt.polymarket.condition);
  assert.equal(partial.evidence, null);
  assert.equal(partial.retryAfter, 61);

  limits.delete(alternate);
  payoutOnly = false;
  const recovered = await GET(new Request(url));
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get("Cache-Control"), "no-store");
  assert.equal(recovered.headers.get("Retry-After"), null);
  assert.deepEqual(await recovered.json(), fixture.receipt);
});

test("keeps the strongest chain retry hint and reports a confirmed foreign proof during a separate outage", { timeout: 5_000 }, async t => {
  t.mock.method(Date, "now", () => (fixture.receipt.window.closesAt + 120) * 1_000);
  const [,,, payout] = pins;
  let foreignProof = false;
  let gate = holdFirstClosingRead();
  t.mock.method(globalThis, "fetch", async (_input: unknown, options?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(options?.body));
    const param = params[0];
    const slowRead = foreignProof ? fixture.foreignClose : payout;
    if (param === slowRead) {
      gate.entered.resolve();
      await gate.release.promise;
    }
    if (param === payout || param === closing) {
      return new Response(null, { status: 429, headers: { "Retry-After": param === payout ? "61" : "23" } });
    }
    const result = records.get(captureKey(method, param));
    assert.notEqual(result, undefined, `Unexpected ${method} read`);
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  async function send(requestUrl: URL) {
    const response = GET(new Request(requestUrl));
    await gate.entered.promise;
    await setImmediate();
    gate.release.resolve();
    return response;
  }

  const unavailable = await send(url);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("Retry-After"), "61");
  assert.equal(unavailable.headers.get("Cache-Control"), "no-store");

  gate = holdFirstClosingRead();
  foreignProof = true;
  const foreign = new URL(url);
  foreign.searchParams.set("receipt", [opening, fixture.foreignClose, ...pins.slice(2)].join(","));
  const rejected = await send(foreign);
  assert.equal(rejected.status, 422);
  assert.equal(rejected.headers.get("Retry-After"), null);
  assert.deepEqual(await rejected.json(), { error: "This transaction belongs to a different Jupiter Forecast market." });
});
