import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { address } from "@solana/kit";
import { forecastIssuer, importForecastPair, parseForecastLink, PolymarketCatalogUnavailable, readJupiterMarket, spotFeed } from "../lib/forecast-market";
import { responseError } from "../lib/http";
import { ReviewError } from "../lib/review-error";
import capturedReceipt from "./fixtures/forecast-receipt-concurrency.json" with { type: "json" };
import closedMarket from "./fixtures/jupiter-closed-market.json" with { type: "json" };

const market = "4cSdaNzQtg8Dmf1BHypZr75TN33QhyEgPUzTJMqcQQ2w";
const otherMarket = "Dh5J4WwvwoS9qDsG5Jed2stCPuffYccj3YvLqSEgVcr";
const opensAt = 1796325300;
const slug = "btc-updown-15m-1796325300";
const link = `https://polymarket.com/event/${slug}`;

function catalogResponse() {
  return Response.json({
    slug, conditionId: `0x${"a".repeat(64)}`, eventStartTime: new Date(opensAt * 1_000).toISOString(),
    endDate: new Date((opensAt + 900) * 1_000).toISOString(),
    resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomes: '["Up","Down"]',
  });
}

function jupiterAccount(window: number, owner: string = forecastIssuer) {
  const data = Buffer.alloc(676);
  data.write("dbbed53700e3c69a", 0, "hex");
  data[8] = 1;
  data.writeBigUInt64LE(BigInt(window), 9);
  data.write(spotFeed, 22, "hex");
  data.writeBigUInt64LE(BigInt(window + 900), 62);
  return { data: [data.toString("base64"), "base64"], owner, executable: false, lamports: 1, rentEpoch: 0, space: 676 };
}

test("parses canonical market links from both supported venues", () => {
  assert.deepEqual(parseForecastLink(`https://jup.ag/prediction/BISON-${market}?ref=example`), { market });
  assert.deepEqual(parseForecastLink(`https://api.jup.ag/prediction/v1/markets/BISON-${market}-DOWN`), { market });
  assert.deepEqual(parseForecastLink(`https://polymarket.com/event/${slug}`), { opensAt: 1796325300 });
});

test("rejects foreign hosts, other series, and off-boundary windows", () => {
  assert.throws(() => parseForecastLink(`https://jup.ag.attacker.invalid/prediction/BISON-${market}`), /supported|international/);
  assert.throws(() => parseForecastLink(`https://polymarket.com/event/${slug.replace("btc", "eth")}`), /outside/);
  assert.throws(() => parseForecastLink("https://polymarket.com/event/btc-updown-15m-1796325301"), /quarter hour/);
});

test("rejects Polymarket links naming two distinct windows across UTC midnight", () => {
  const midnight = Date.parse("2026-12-04T00:00:00Z") / 1_000;
  const before = `btc-updown-15m-${midnight - 900}`;
  const after = `btc-updown-15m-${midnight}`;
  for (const [first, second] of [[before, after], [after, before]]) {
    assert.throws(() => parseForecastLink(`https://polymarket.com/event/${first}/market/${second}`),
      { status: 422, message: /more than one BTC 15-minute window/ });
  }
  assert.deepEqual(parseForecastLink(`https://polymarket.com/event/${after}/market/${after}`), { opensAt: midnight });
  assert.deepEqual(parseForecastLink(`https://gamma-api.polymarket.com/markets/slug/${before}`), { opensAt: midnight - 900 });
});

test("keeps valid Solana Retry-After only when finalized provider fallbacks are exhausted", async t => {
  const primary = "solana-rpc.publicnode.com";
  const alternate = "api.mainnet-beta.solana.com";
  const now = Date.parse("2026-12-04T06:45:40.348Z");
  t.mock.method(Date, "now", () => now);
  const reads: string[] = [];
  type RpcReply = (id: string) => Response;
  const rateLimited = (hint?: string) => () => new Response(null, {
    status: 429, headers: hint === undefined ? undefined : { "Retry-After": hint },
  });
  const unavailable = () => new Response(null, { status: 503 });
  const finalized = (value: ReturnType<typeof jupiterAccount>): RpcReply => id =>
    Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 110 }, value } });
  let first: RpcReply = unavailable;
  let second: RpcReply = unavailable;
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    assert([primary, alternate].includes(host));
    reads.push(host);
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(method, "getAccountInfo");
    assert.equal(params[0], market);
    return (host === primary ? first : second)(id);
  });

  const load = () => readJupiterMarket(address(market), { preferSettled: true });
  for (const [hint, expected] of [
    ["10", "10"],
    [new Date("2026-12-04T06:45:47Z").toUTCString(), "7"],
    ["0", "0"],
    [undefined, null],
    ["-1", null],
    ["2026-12-04T06:45:47Z", null],
    ["9007199254740992", null],
  ] as const) {
    second = rateLimited(hint);
    reads.length = 0;
    const response = await load().catch(responseError);
    assert(response instanceof Response);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), expected);
    assert.deepEqual(reads, [primary, alternate]);
  }

  first = rateLimited("20");
  second = rateLimited("10");
  const both = await load().catch(responseError);
  assert(both instanceof Response);
  assert.equal(both.headers.get("Retry-After"), "20");

  first = () => new Response(null, { status: 503, headers: { "Retry-After": "60" } });
  const maintenance = await load().catch(responseError);
  assert(maintenance instanceof Response);
  assert.equal(maintenance.status, 503);
  assert.equal(maintenance.headers.get("Retry-After"), "60");

  const settled = jupiterAccount(opensAt);
  const bytes = Buffer.from(settled.data[0], "base64");
  bytes.writeBigUInt64LE(108n, 594);
  settled.data[0] = bytes.toString("base64");
  second = finalized(settled);
  reads.length = 0;
  assert.equal((await load()).settledSlot, 108n);
  assert.deepEqual(reads, [primary, alternate]);

  first = finalized(jupiterAccount(opensAt));
  second = rateLimited("20");
  reads.length = 0;
  assert.equal((await load()).settledSlot, 0n);
  assert.deepEqual(reads, [primary, alternate]);

  first = rateLimited("20");
  second = finalized(jupiterAccount(opensAt, "11111111111111111111111111111111"));
  await assert.rejects(load(), { status: 422 });
});

test("shares only unfinished Jupiter account reads with identical provider and slot requirements", async t => {
  const primary = "solana-rpc.publicnode.com";
  const reserve = "api.mainnet-beta.solana.com";
  const marketId = address(capturedReceipt.receipt.jupiter.market);
  const archived = capturedReceipt.captured.find(record => record.method === "getAccountInfo" && record.param === marketId);
  assert(archived?.result && typeof archived.result === "object" && "context" in archived.result && archived.result.context);
  const minContextSlot = archived.result.context.slot;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reads: { host: string; minContextSlot?: number }[] = [];
  let fault = true;
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(method, "getAccountInfo");
    assert.equal(params[0], marketId);
    const minContextSlot: number | undefined = params[1].minContextSlot;
    reads.push({ host, minContextSlot });
    if (fault && host === primary && minContextSlot === undefined) {
      entered.resolve();
      await release.promise;
      return new Response(null, { status: 503, headers: { "Retry-After": "19" } });
    }
    return Response.json({ jsonrpc: "2.0", id, result: archived.result });
  });

  const imported = readJupiterMarket(marketId);
  await entered.promise;
  let settledFromReserve = 0;
  const asReceipt = readJupiterMarket(marketId, {
    preferSettled: true, onSettledFromReserve: () => { settledFromReserve++; },
  });
  try {
    await setImmediate();
    const bounded = await readJupiterMarket(marketId, { minContextSlot: BigInt(minContextSlot) });
    release.resolve();
    const [scope, proof] = await Promise.all([imported, asReceipt]);
    assert.deepEqual(proof, scope);
    assert.deepEqual(bounded, scope);
    assert.equal(settledFromReserve, 1);
    assert.deepEqual(reads, [
      { host: primary, minContextSlot: undefined }, { host: primary, minContextSlot }, { host: reserve, minContextSlot: undefined },
    ]);

    fault = false;
    reads.length = 0;
    assert.deepEqual(await readJupiterMarket(marketId), scope);
    assert.deepEqual(reads, [{ host: primary, minContextSlot: undefined }]);
  } finally {
    release.resolve();
    await Promise.allSettled([imported, asReceipt]);
  }
});

test("retries unreadable finalized Jupiter accounts and rejects supported-layout conflicts", async t => {
  const primary = "solana-rpc.publicnode.com";
  const alternate = "api.mainnet-beta.solana.com";
  const healthy = jupiterAccount(opensAt);
  const bytes = Buffer.from(healthy.data[0], "base64");
  let first: unknown = healthy;
  let second: unknown = healthy;
  let firstSlot: number | undefined = 110;
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    reads.push(host);
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(method, "getAccountInfo");
    assert.equal(params[0], market);
    assert.equal(params[1].encoding, "base64");
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    assert.equal(Number(params[1].minContextSlot), 105);
    const value = host === primary ? first : second;
    const slot = host === primary ? firstSlot : 110;
    return Response.json({ jsonrpc: "2.0", id, result: { context: { slot }, value } });
  });

  const readMarket = () => readJupiterMarket(address(market), { minContextSlot: 105n });
  const baseline = await readMarket();
  assert.equal(baseline.opensAt, opensAt);
  assert.deepEqual(reads, [primary]);
  const short = bytes.subarray(0, 100).toString("base64");
  for (const damaged of [
    { data: ["", "base64"] }, { data: ["!malformed", "base64"] }, { data: [healthy.data[0] + "!", "base64"] },
    { data: [short, "base64"] }, { data: [short, "base64"], space: undefined },
  ]) {
    first = { ...healthy, ...damaged };
    reads.length = 0;
    assert.deepEqual(await readMarket(), baseline);
    assert.deepEqual(reads, [primary, alternate]);
  }
  second = first;
  reads.length = 0;
  await assert.rejects(readMarket(), { status: 503 });
  assert.deepEqual(reads, [primary, alternate]);
  second = healthy;

  for (const conflict of [
    { owner: "11111111111111111111111111111111", data: ["", "base64"] },
    { executable: true, data: ["", "base64"] },
    { space: 100, data: [short, "base64"] },
    { space: 0, data: ["", "base64"] },
    ...[0, 8, 9, 22, 62].flatMap(offset => {
      const wrong = Buffer.from(bytes);
      wrong[offset] ^= 1;
      return [
        { data: [wrong.toString("base64"), "base64"] },
        { data: [wrong.subarray(0, offset === 9 ? 17 : 100).toString("base64"), "base64"] },
      ];
    }),
  ]) {
    first = { ...healthy, ...conflict };
    reads.length = 0;
    await assert.rejects(readMarket(), { status: 422 });
    assert.deepEqual(reads, [primary]);
  }

  first = healthy;
  for (const tooEarlyOrMissing of [104, undefined]) {
    firstSlot = tooEarlyOrMissing;
    reads.length = 0;
    assert.deepEqual(await readMarket(), baseline);
    assert.deepEqual(reads, [primary, alternate]);
  }
});

test("requires explicit finalized Jupiter account owner and executability metadata", async t => {
  const primary = "solana-rpc.publicnode.com";
  const alternate = "api.mainnet-beta.solana.com";
  const archived = capturedReceipt.captured.find(record =>
    record.method === "getAccountInfo" && record.param === "3fQKpYTCoR8rQArF9fNYdoUxUw6ZZaE8PhPTD9yh3CA6");
  assert(archived && typeof archived.param === "string" && archived.result && typeof archived.result === "object" &&
    "value" in archived.result && "context" in archived.result);
  const marketId = address(archived.param);
  const { context, value } = archived.result;
  assert(context && value && value.owner === forecastIssuer && value.executable === false);
  let first: unknown = value;
  let second: unknown = value;
  let firstSlot = context.slot;
  const reads: string[] = [];

  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    reads.push(host);
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(method, "getAccountInfo");
    assert.equal(params[0], marketId);
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    assert.equal(Number(params[1].minContextSlot), context.slot);
    const result = host === primary ? { context: { ...context, slot: firstSlot }, value: first } :
      { context, value: second };
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const load = () => readJupiterMarket(marketId, { minContextSlot: BigInt(context.slot) });
  const verified = await load();
  assert.equal(verified.opensAt, 1796365800);
  assert.deepEqual(reads, [primary]);
  for (const damaged of [
    { owner: undefined }, { owner: "not-an-address" }, { owner: null },
    { executable: undefined }, { executable: "false" }, { executable: null },
  ]) {
    first = { ...value, ...damaged };
    reads.length = 0;
    assert.deepEqual(await load(), verified);
    assert.deepEqual(reads, [primary, alternate]);
  }
  second = first;
  await assert.rejects(load(), { status: 503 });
  second = value;

  for (const conflict of [
    { owner: "11111111111111111111111111111111", executable: undefined },
    { owner: undefined, executable: true },
    ...[0, 8, 22, 62].map(offset => {
      const wrong = Buffer.from(value.data[0], "base64");
      wrong[offset] ^= 1;
      return { data: [wrong.toString("base64"), "base64"], executable: undefined };
    }),
  ]) {
    first = { ...value, ...conflict };
    reads.length = 0;
    await assert.rejects(load(), { status: 422 });
    assert.deepEqual(reads, [primary]);
  }

  first = value;
  firstSlot = context.slot - 1;
  reads.length = 0;
  assert.deepEqual(await load(), verified);
  assert.deepEqual(reads, [primary, alternate]);
});

test("reads exact finalized ClosedMarket metadata without synthesizing prices or settlement", async t => {
  // Captured at 477312620, immediately after the issuer's CloseMarket2 transactions.
  const snapshots = [
    { market: address("3E3psjpTPDNMynJ2bsDVbPCNEmDTnBBwk95xUyJXZVtw"), opensAt: 1796286600,
      compactedSlot: 477311382n, compactedAt: 1796373915n, data: "Yxkz/qG0lJMBiCgRawAAAACWMXMcAAAAAJt9EmsAAAAA/vo=" },
    { market: address("9ariVuYMXSeQGeVEwkzZaiCKV53hM6g8xnNrCxAuTdgi"), opensAt: 1796285700,
      compactedSlot: 477307175n, compactedAt: 1796373014n, data: "Yxkz/qG0lJMBBCURawAAAAAnIXMcAAAAABZ6EmsAAAAA//8=" },
  ];
  const primary = "solana-rpc.publicnode.com";
  const alternate = "api.mainnet-beta.solana.com";
  const contextSlot = 477312620;
  let current = snapshots[0];
  const written = { owner: forecastIssuer, executable: false, lamports: 1, rentEpoch: 0, space: 35 };
  const full = () => ({ ...written, data: [current.data, "base64"] });
  let first: unknown = full();
  let firstSlot: number | undefined = contextSlot;
  let alternateHealthy = true;
  let minContextSlot = 477300000n;
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    reads.push(host);
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(method, "getAccountInfo");
    assert.equal(params[0], current.market);
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    assert.equal(params[1].minContextSlot, Number(minContextSlot));
    const result = host === primary || !alternateHealthy ? { context: { slot: firstSlot }, value: first } :
      { context: { slot: contextSlot }, value: full() };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const load = () => readJupiterMarket(current.market, { minContextSlot, preferSettled: true });
  for (const snapshot of snapshots) {
    current = snapshot;
    first = full();
    reads.length = 0;
    const { data: _captured, ...window } = snapshot;
    assert.deepEqual(await load(), { ...window, contextSlot: BigInt(contextSlot), closesAt: snapshot.opensAt + 900 });
    assert.deepEqual(reads, [primary]);
  }

  current = snapshots[0];
  first = full();
  const exact = await load();
  const bytes = Buffer.from(current.data, "base64");
  for (const damaged of [
    { data: [bytes.subarray(0, 7).toString("base64"), "base64"] },
    { data: [bytes.subarray(0, 33).toString("base64"), "base64"] },
    { space: undefined }, { owner: undefined }, { executable: undefined },
  ]) {
    first = { ...full(), ...damaged };
    reads.length = 0;
    assert.deepEqual(await load(), exact);
    assert.deepEqual(reads, [primary, alternate]);
  }
  first = full();
  for (const lagging of [Number(current.compactedSlot) - 1, undefined]) {
    firstSlot = lagging;
    reads.length = 0;
    assert.deepEqual(await load(), exact);
    assert.deepEqual(reads, [primary, alternate]);
  }
  alternateHealthy = false;
  await assert.rejects(load(), { status: 503 });
  alternateHealthy = true;
  firstSlot = contextSlot;
  minContextSlot = BigInt(contextSlot + 1);
  await assert.rejects(load(), { status: 503 });
  minContextSlot = 477300000n;

  const offBoundary = Buffer.from(bytes);
  offBoundary.writeBigUInt64LE(BigInt(current.opensAt + 1), 9);
  const closedTooEarly = Buffer.from(bytes);
  closedTooEarly.writeBigUInt64LE(BigInt(current.opensAt + 899), 25);
  const missingCompactionSlot = Buffer.from(bytes);
  missingCompactionSlot.writeBigUInt64LE(0n, 17);
  for (const conflict of [
    ...[0, 8].map(offset => {
      const wrong = Buffer.from(bytes);
      wrong[offset] ^= 1;
      return { data: [wrong.toString("base64"), "base64"] };
    }),
    ...[offBoundary, closedTooEarly, missingCompactionSlot].map(wrong => ({ data: [wrong.toString("base64"), "base64"] })),
    { owner: "11111111111111111111111111111111" }, { executable: true }, { space: 676 },
  ]) {
    first = { ...full(), ...conflict };
    reads.length = 0;
    await assert.rejects(load(), { status: 422 });
    assert.deepEqual(reads, [primary]);
  }
});

test("keeps retrying for a missing market near its window and stops for archived pairs", async t => {
  let now = opensAt * 1_000;
  let catalogPublished = false;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    if (new URL(input).hostname === "gamma-api.polymarket.com") {
      if (!catalogPublished) return new Response(null, { status: 404 });
      return catalogResponse();
    }
    if (new URL(input).hostname === "lite-api.jup.ag") return Response.json({ data: [] });
    const { id } = JSON.parse(String(init?.body));
    return Response.json({ jsonrpc: "2.0", id, result: [] });
  });

  for (const published of [false, true]) {
    catalogPublished = published;
    const venue = published ? "Jupiter Forecast" : "Polymarket";
    now = opensAt * 1_000;
    await assert.rejects(importForecastPair(link), error =>
      error instanceof ReviewError && error.status === 503 && error.message.startsWith(venue));
    now = (opensAt + 1_200) * 1_000;
    await assert.rejects(importForecastPair(link), error =>
      error instanceof ReviewError && error.status === 404 && error.message.startsWith(venue));
  }
});

test("shares only the active Gamma slug read across imports and keeps each caller's catalog failure metadata", async t => {
  const opensAt = 1796286600;
  const closesAt = opensAt + 900;
  const slug = `btc-updown-15m-${opensAt}`;
  const conditionId = `0x${"a".repeat(64)}`;
  const polymarket = `https://polymarket.com/event/${slug}`;
  const jupiter = `https://jup.ag/prediction/BISON-${market}`;
  const compactMarket = "3E3psjpTPDNMynJ2bsDVbPCNEmDTnBBwk95xUyJXZVtw";
  const compactJupiter = `https://jup.ag/prediction/BISON-${compactMarket}`;
  const listing = () => Response.json({ slug, conditionId,
    eventStartTime: new Date(opensAt * 1_000).toISOString(), endDate: new Date(closesAt * 1_000).toISOString(),
    resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomes: ["Up", "Down"],
  });
  let gate = Promise.withResolvers<Response>();
  let reads = 0;
  t.mock.method(Date, "now", () => (closesAt + 600) * 1_000);
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "gamma-api.polymarket.com") {
      assert.equal(url.pathname, `/markets/slug/${slug}`);
      assert.equal(init?.cache, "no-store");
      reads++;
      return gate.promise;
    }
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "getProgramAccounts") return reply([{ pubkey: market }]);
    assert.equal(method, "getAccountInfo");
    assert([market, compactMarket].includes(params[0]));
    return reply({ context: closedMarket.context, value: params[0] === market ? jupiterAccount(opensAt) : closedMarket.value });
  });

  async function importTogether(links: string[], response: Response) {
    gate = Promise.withResolvers<Response>();
    const priorReads = reads;
    const results = Promise.allSettled(links.map(importForecastPair));
    await setImmediate();
    gate.resolve(response);
    const completed = await results;
    assert.equal(reads - priorReads, 1);
    return completed;
  }

  const pair = { opensAt, closesAt, jupiter: { market }, polymarket: { condition: conditionId, slug } };
  assert.deepEqual(await importTogether([polymarket, jupiter], listing()), [
    { status: "fulfilled", value: pair }, { status: "fulfilled", value: pair },
  ]);

  const unavailable = new Response(null, { status: 503, headers: { "Retry-After": "47" } });
  const [uncompacted, compacted] = await importTogether([polymarket, compactJupiter], unavailable);
  assert(uncompacted.status === "rejected" && uncompacted.reason instanceof PolymarketCatalogUnavailable);
  assert(compacted.status === "rejected" && compacted.reason instanceof PolymarketCatalogUnavailable);
  assert.notEqual(uncompacted.reason, compacted.reason);
  assert.equal(uncompacted.reason.compacted, undefined);
  assert.equal(compacted.reason.compacted, true);
  for (const { reason } of [uncompacted, compacted]) {
    assert.equal(reason.status, 503);
    assert.equal(reason.opensAt, opensAt);
    assert.equal(reason.retryAfter, 47);
  }

  assert.deepEqual(await importTogether([jupiter], listing()), [{ status: "fulfilled", value: pair }]);
  assert.equal(reads, 3);
});

test("keeps the strongest backoff across concurrent Polymarket URL discovery", async t => {
  const { window, jupiter, polymarket } = capturedReceipt.receipt;
  const market = jupiter.market;
  const slug = polymarket.slug;
  const link = `https://polymarket.com/event/${slug}`;
  const account = capturedReceipt.captured.find(record => record.method === "getAccountInfo" && record.param === market);
  assert(account);
  let now = (window.opensAt + 60) * 1_000;
  let slow: "Gamma" | "Jupiter" = "Gamma";
  let index: "available" | "absent" | number = 13;
  let gamma: "available" | "conflict" | "absent" | number = 61;
  const limited = (status: number, hint: number) => new Response(null, {
    status, headers: { "Retry-After": String(hint) },
  });
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "gamma-api.polymarket.com") {
      assert.equal(url.pathname, `/markets/slug/${slug}`);
      if (slow === "Gamma") await setImmediate();
      if (typeof gamma === "number") return limited(429, gamma);
      if (gamma === "absent") return new Response(null, { status: 404 });
      return Response.json({ slug, conditionId: polymarket.condition,
        eventStartTime: new Date(window.opensAt * 1_000).toISOString(),
        endDate: new Date(window.closesAt * 1_000).toISOString(),
        resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams",
        outcomes: gamma === "conflict" ? ["Down", "Up"] : ["Up", "Down"],
      });
    }
    if (url.hostname === "lite-api.jup.ag") return Response.json({ data: [] });
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "getProgramAccounts") {
      if (slow === "Jupiter") await setImmediate();
      if (typeof index === "number") return limited(503, index);
      return reply(index === "available" ? [{ pubkey: market }] : []);
    }
    assert.equal(method, "getAccountInfo");
    assert.equal(params[0], market);
    return reply(account.result);
  });

  const load = () => importForecastPair(link);
  await assert.rejects(load(), { status: 503, retryAfter: 61 });

  slow = "Jupiter";
  index = 72;
  await assert.rejects(load(), { status: 503, retryAfter: 72 });

  slow = "Gamma";
  gamma = "conflict";
  await assert.rejects(load(), { status: 422, retryAfter: undefined });

  now = (window.closesAt + 600) * 1_000;
  gamma = "absent";
  await assert.rejects(load(), error => error instanceof PolymarketCatalogUnavailable &&
    error.status === 404 && error.retryAfter === undefined);

  slow = "Jupiter";
  gamma = 61;
  index = "absent";
  await assert.rejects(load(), { status: 404, retryAfter: undefined });

  index = "available";
  gamma = "available";
  assert.deepEqual(await load(), { ...window, jupiter: { market }, polymarket: { condition: polymarket.condition, slug } });
});

test("keeps a slow Solana backoff when another candidate from the same index is unreadable", async t => {
  const { window, jupiter, polymarket } = capturedReceipt.receipt;
  const market = jupiter.market;
  const account = capturedReceipt.captured.find(record => record.method === "getAccountInfo" && record.param === market);
  assert(account);
  let actualAvailable = false;
  let staleAvailable = false;
  t.mock.method(Date, "now", () => (window.opensAt + 60) * 1_000);
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "gamma-api.polymarket.com") return Response.json({
      slug: polymarket.slug, conditionId: polymarket.condition,
      eventStartTime: new Date(window.opensAt * 1_000).toISOString(),
      endDate: new Date(window.closesAt * 1_000).toISOString(),
      resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomes: ["Up", "Down"],
    });
    if (url.hostname === "lite-api.jup.ag") return Response.json({ data: [] });
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "getProgramAccounts") return reply(url.hostname === "api.mainnet-beta.solana.com"
      ? [{ pubkey: otherMarket }, { pubkey: market }] : []);
    assert.equal(method, "getAccountInfo");
    if (params[0] === otherMarket) return staleAvailable
      ? reply({ context: { slot: 1 }, value: jupiterAccount(window.closesAt) })
      : new Response(null, { status: 503 });
    assert.equal(params[0], market);
    if (actualAvailable) return reply(account.result);
    await setImmediate();
    return new Response(null, { status: 429, headers: { "Retry-After": "61" } });
  });

  const load = () => importForecastPair(`https://polymarket.com/event/${polymarket.slug}`);
  await assert.rejects(load(), { status: 503, retryAfter: 61 });

  actualAvailable = true;
  await assert.rejects(load(), { status: 503, retryAfter: undefined });
  staleAvailable = true;
  assert.deepEqual(await load(), { ...window, jupiter: { market },
    polymarket: { condition: polymarket.condition, slug: polymarket.slug } });
});

test("treats an unreadable Gamma success as unavailable and rejects readable market conflicts", async t => {
  const archivedMarket = "3fQKpYTCoR8rQArF9fNYdoUxUw6ZZaE8PhPTD9yh3CA6";
  const archived = capturedReceipt.captured.find(record =>
    record.method === "getAccountInfo" && record.param === archivedMarket);
  assert(archived);
  const catalogOpensAt = 1796365800;
  const known = {
    slug: `btc-updown-15m-${catalogOpensAt}`,
    conditionId: "0x01c13d04350d745f48e43de15bc87b36ff000000000000000000000000000000",
    eventStartTime: "2026-12-04T06:30:00Z",
    endDate: "2026-12-04T06:45:00Z",
    resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams",
    outcomes: '["Up", "Down"]',
  };
  const canonical = `https://jup.ag/prediction/BISON-${archivedMarket}`;
  let catalog: Response;
  let catalogReads = 0;
  t.mock.method(Date, "now", () => Date.parse("2026-12-04T07:15:40.348Z"));
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "gamma-api.polymarket.com") {
      assert.equal(url.pathname, `/markets/slug/${known.slug}`);
      catalogReads++;
      return catalog;
    }
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(method, "getAccountInfo");
    assert.equal(params[0], archivedMarket);
    return Response.json({ jsonrpc: "2.0", id, result: archived.result });
  });

  for (const [status, hint, expected] of [
    [429, "37", 37], [429, new Date("2026-12-04T07:16:17Z").toUTCString(), 37],
    [429, "0", 0], [429, null, undefined], [429, "-1", undefined],
    [503, "37", 37], [502, "37", undefined], [404, "37", undefined],
  ] as const) {
    catalog = new Response(null, { status, headers: hint === null ? undefined : { "Retry-After": hint } });
    catalogReads = 0;
    await assert.rejects(importForecastPair(canonical), error => error instanceof PolymarketCatalogUnavailable &&
      error.status === (status === 404 ? 404 : 503) && error.opensAt === catalogOpensAt && error.retryAfter === expected);
    assert.equal(catalogReads, 1);
  }

  for (const body of [new Response('{"slug":'), Response.json(null), Response.json([]), Response.json({})]) {
    catalog = body;
    await assert.rejects(importForecastPair(canonical), error =>
      error instanceof PolymarketCatalogUnavailable && error.status === 503 && error.opensAt === catalogOpensAt);
  }

  for (const outcomes of [undefined, null, {}, 42]) {
    catalog = Response.json({ ...known, outcomes });
    await assert.rejects(importForecastPair(canonical), error =>
      error instanceof PolymarketCatalogUnavailable && error.condition === known.conditionId);
  }

  for (const body of [
    { ...known, eventStartTime: "2026-12-01T00:00:00Z", outcomes: {} },
    { ...known, resolutionSource: "https://example.com", outcomes: ["Up", "Down"] },
    { ...known, outcomes: '["U p", "Down"]' },
    { ...known, outcomes: '["Up", "Down "]' },
    { ...known, outcomes: '["Down", "Up"]' },
    { ...known, outcomes: '["Up", "Down",]' },
    { ...known, outcomes: 'null' },
    { ...known, outcomes: ["U p", "Down"] },
    { ...known, outcomes: ["Down", "Up"] },
    { ...known, outcomes: ["Yes", "No"] },
    { ...known, outcomes: ["Up", null] },
    { ...known, outcomes: ["Up", "Down", "Other"] },
  ]) {
    catalog = Response.json(body);
    await assert.rejects(importForecastPair(canonical), { status: 422 });
  }
  catalog = Response.json({ ...known, outcomes: ["Up", "Down"], endDate: undefined });
  await assert.rejects(importForecastPair(canonical), { status: 503 });

  catalog = Response.json(known);
  const pair = await importForecastPair(canonical);
  assert.equal(pair.polymarket.condition, known.conditionId);
  for (const outcomes of [JSON.parse(known.outcomes), ' [\n "Up",\t"Down"\n ] ', '["\\u0055p", "Down"]']) {
    catalog = Response.json({ ...known, outcomes });
    assert.deepEqual(await importForecastPair(canonical), pair);
  }
});

test("falls back from empty and stale Jupiter indexes, and rejects ambiguous or foreign matches", async t => {
  let firstIndex: string[] = [];
  let secondIndex = [market];
  let otherAccount = jupiterAccount(opensAt - 900);
  let firstFailure: (() => Response) | undefined;
  let secondFailure: (() => Response) | undefined;
  let accountFailure: (() => Response) | undefined;
  let now = opensAt + 1_200;
  const unavailableIndex = () => new Response(null, { status: 503 });
  const limited = (hint: string) => () => new Response(null, { status: 429, headers: { "Retry-After": hint } });
  const fullReads: string[] = [];
  t.mock.method(Date, "now", () => now * 1_000);
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const host = new URL(input).hostname;
    if (host === "gamma-api.polymarket.com") return catalogResponse();
    if (host === "lite-api.jup.ag") return new Response(null, { status: 503 });
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === "getProgramAccounts") {
      const compacted = params[1].filters[0].dataSize === 35;
      if (!compacted) fullReads.push(host);
      const primary = host === "api.mainnet-beta.solana.com";
      const failure = primary ? firstFailure : secondFailure;
      if (failure) return failure();
      const result = (compacted ? [] : primary ? firstIndex : secondIndex).map(pubkey => ({ pubkey, account: jupiterAccount(opensAt) }));
      return Response.json({ jsonrpc: "2.0", id, result });
    }
    assert.equal(method, "getAccountInfo");
    if (accountFailure) return accountFailure();
    const value = params[0] === market ? jupiterAccount(opensAt) : otherAccount;
    return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } });
  });

  for (const primaryMatches of [[], [otherMarket]]) {
    firstIndex = primaryMatches;
    fullReads.length = 0;
    const pair = await importForecastPair(link);
    assert.equal(pair.jupiter.market, market);
    assert.equal(pair.opensAt, opensAt);
    assert.equal(pair.closesAt, opensAt + 900);
    assert.deepEqual(fullReads, ["api.mainnet-beta.solana.com", "api.mainnet.solana.com"]);
  }

  firstIndex = [market, market];
  fullReads.length = 0;
  assert.equal((await importForecastPair(link)).jupiter.market, market);
  assert.deepEqual(fullReads, ["api.mainnet-beta.solana.com"]);

  firstIndex = [market, otherMarket];
  otherAccount = jupiterAccount(opensAt);
  await assert.rejects(importForecastPair(link), { status: 422, message: /Several Jupiter markets/ });

  firstIndex = [otherMarket];
  secondIndex = [];
  otherAccount = jupiterAccount(opensAt, "11111111111111111111111111111111");
  await assert.rejects(importForecastPair(link), { status: 404 });

  secondFailure = unavailableIndex;
  const unavailable = "Jupiter Forecast market lookup is temporarily unavailable.";
  await assert.rejects(importForecastPair(link), { status: 503, message: unavailable, retryAfter: undefined });

  firstFailure = unavailableIndex;
  const closedGuidance = `${unavailable} Paste the Jupiter Forecast market link for the same window.`;
  await assert.rejects(importForecastPair(link), {
    status: 503, message: closedGuidance, retryAfter: undefined,
  });

  firstFailure = limited("41");
  secondFailure = limited("23");
  fullReads.length = 0;
  await assert.rejects(importForecastPair(link), { status: 503, message: closedGuidance, retryAfter: 41 });
  assert.deepEqual(fullReads, ["api.mainnet-beta.solana.com", "api.mainnet.solana.com"]);

  firstFailure = limited("0");
  secondFailure = limited("-1");
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 0 });

  firstFailure = undefined;
  firstIndex = [market];
  accountFailure = limited("72");
  secondFailure = limited("23");
  await assert.rejects(importForecastPair(link), { status: 503, message: closedGuidance, retryAfter: 72 });

  accountFailure = undefined;
  firstFailure = limited("41");
  secondFailure = undefined;
  secondIndex = [market];
  assert.equal((await importForecastPair(link)).jupiter.market, market);

  secondIndex = [market, otherMarket];
  otherAccount = jupiterAccount(opensAt);
  await assert.rejects(importForecastPair(link), { status: 422, message: /Several Jupiter markets/ });

  now = opensAt + 899;
  secondFailure = unavailableIndex;
  await assert.rejects(importForecastPair(link), { status: 503, message: unavailable, retryAfter: 41 });
});

test("rejects distinct finalized Jupiter matches observed across live index fallbacks", async t => {
  const unreadableMarket = "3E3psjpTPDNMynJ2bsDVbPCNEmDTnBBwk95xUyJXZVtw";
  const primary = "api.mainnet-beta.solana.com";
  const reserve = "api.mainnet.solana.com";
  let first = [market, unreadableMarket];
  let second: string[] | null = [otherMarket];
  const indexReads: string[] = [];
  const accountReads: string[] = [];
  const limited = (status: number, hint: string) => new Response(null, { status, headers: { "Retry-After": hint } });
  t.mock.method(Date, "now", () => (opensAt + 60) * 1_000);
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const host = new URL(input).hostname;
    if (host === "gamma-api.polymarket.com") return catalogResponse();
    if (host === "lite-api.jup.ag") return limited(429, "47");
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === "getProgramAccounts") {
      assert([primary, reserve].includes(host));
      assert.equal(params[1].filters[0].dataSize, 676);
      indexReads.push(host);
      const candidates = host === primary ? first : second;
      if (candidates === null) return limited(503, "43");
      const result = candidates.map(pubkey => ({ pubkey, account: jupiterAccount(opensAt) }));
      return Response.json({ jsonrpc: "2.0", id, result });
    }
    assert.equal(method, "getAccountInfo");
    const candidate = params[0];
    accountReads.push(candidate);
    if (candidate === unreadableMarket) return limited(429, "53");
    assert([market, otherMarket].includes(candidate));
    return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: jupiterAccount(opensAt) } });
  });

  await assert.rejects(importForecastPair(link), { status: 422, message: /Several Jupiter markets/ });
  assert.deepEqual(indexReads, [primary, reserve]);
  assert(accountReads.includes(market) && accountReads.includes(otherMarket));

  second = [market];
  assert.equal((await importForecastPair(link)).jupiter.market, market);
  second = null;
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 53 });

  first = [market];
  indexReads.length = 0;
  accountReads.length = 0;
  assert.equal((await importForecastPair(link)).jupiter.market, market);
  assert.deepEqual(indexReads, [primary]);
  assert.deepEqual(accountReads, [market]);
});

test("finds a compacted candidate only for an exact closed Polymarket window", async t => {
  const market = "3E3psjpTPDNMynJ2bsDVbPCNEmDTnBBwk95xUyJXZVtw";
  const opensAt = 1796286600;
  const slug = `btc-updown-15m-${opensAt}`;
  const link = `https://polymarket.com/event/${slug}`;
  const conditionId = "0x01807bb99f4408b76896e7cb37bf066a6e000000000000000000000000000000";
  let now = closedMarket.settlement.blockTime * 1_000 + 86_400_000;
  let compactedIndexes: [string[] | number, string[] | number] = [[market], [market]];
  let fullFailure: number | undefined = 73;
  let olderIndexMarkets: string[] = [];
  let alternateFullMarkets: string[] = [];
  let otherFullAccount: ReturnType<typeof jupiterAccount> | undefined;
  let unavailableMarket: string | undefined;
  let value: typeof closedMarket.value | null = closedMarket.value;
  let beforeCompaction: ReturnType<typeof jupiterAccount> | undefined;
  let catalogRateLimited = false;
  const lookups: number[] = [];
  let accountReads = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname, pathname } = new URL(String(input));
    if (hostname === "gamma-api.polymarket.com") {
      assert.equal(pathname, `/markets/slug/${slug}`);
      if (catalogRateLimited) return new Response(null, { status: 429, headers: { "Retry-After": "29" } });
      return Response.json({ slug, conditionId, eventStartTime: "2026-12-03T08:30:00Z", endDate: "2026-12-03T08:45:00Z",
        resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomes: ["Up", "Down"] });
    }
    if (hostname === "lite-api.jup.ag") return Response.json({ data: [] });
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const limited = (retryAfter: number) => new Response(null, { status: 429, headers: { "Retry-After": String(retryAfter) } });
    if (method === "getProgramAccounts") {
      const query = params[1];
      assert.equal(params[0], forecastIssuer);
      assert.equal(query.commitment ?? "finalized", "finalized");
      assert.deepEqual(query.dataSlice, { offset: 0, length: 0 });
      const size = query.filters[0].dataSize;
      lookups.push(size);
      const index = hostname === "api.mainnet-beta.solana.com" ? 0 : 1;
      if (size === 676) {
        if (index !== 0) return reply(alternateFullMarkets.map(pubkey => ({ pubkey })));
        return fullFailure === undefined ? reply(olderIndexMarkets.map(pubkey => ({ pubkey }))) : limited(fullFailure);
      }
      assert.deepEqual(query.filters, [
        { dataSize: 35 },
        { memcmp: { offset: 0, bytes: "HaNzHQ9BgrE", encoding: "base58" } },
        { memcmp: { offset: 9, bytes: "PmtYnfgKXmH", encoding: "base58" } },
      ]);
      const candidates = compactedIndexes[index];
      return typeof candidates === "number" ? limited(candidates) : reply(candidates.map(pubkey => ({ pubkey })));
    }
    assert.equal(method, "getAccountInfo");
    accountReads++;
    if (params[0] === unavailableMarket) return limited(97);
    if (params[0] === otherMarket && otherFullAccount) {
      return reply({ context: closedMarket.context, value: otherFullAccount });
    }
    assert.equal(params[0], market);
    const account = beforeCompaction ?? value;
    beforeCompaction = undefined;
    return reply({ context: closedMarket.context, value: account });
  });

  assert.deepEqual(await importForecastPair(link), { opensAt, closesAt: opensAt + 900,
    jupiter: { market, compacted: true, indexRetryAt: now + 73_000 }, polymarket: { condition: conditionId, slug } });
  assert.deepEqual(lookups, [676, 676, 35, 35]);
  assert.equal(accountReads, 1);

  lookups.length = 0;
  accountReads = 0;
  const canonical = `https://jup.ag/prediction/BISON-${market}`;
  assert.deepEqual((await importForecastPair(canonical)).jupiter, { market, compacted: true });
  assert.equal(accountReads, 1);
  assert.deepEqual(lookups, []);
  catalogRateLimited = true;
  await assert.rejects(importForecastPair(canonical), error =>
    error instanceof PolymarketCatalogUnavailable && error.compacted === true && error.opensAt === opensAt && error.retryAfter === 29);
  assert.equal(accountReads, 2);
  assert.deepEqual(lookups, []);
  catalogRateLimited = false;

  compactedIndexes = [[market], [otherMarket]];
  accountReads = 0;
  await assert.rejects(importForecastPair(link), { status: 422, message: /Import the intended Jupiter market link/ });
  assert.equal(accountReads, 0);

  compactedIndexes = [91, []];
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 91 });
  compactedIndexes = [23, []];
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 73 });

  compactedIndexes = [23, [market]];
  assert.equal((await importForecastPair(link)).jupiter.compacted, true);

  const corrupt = Buffer.from(value.data[0], "base64");
  corrupt.writeBigUInt64LE(BigInt(opensAt + 900), 9);
  value = { ...value, data: [corrupt.toString("base64"), "base64"] };
  await assert.rejects(importForecastPair(link), { status: 422 });

  now = (opensAt + 89) * 1_000;
  lookups.length = 0;
  fullFailure = undefined;
  await assert.rejects(importForecastPair(link), { status: 503 });
  assert.deepEqual(lookups, [676, 676]);

  now = closedMarket.settlement.blockTime * 1_000 + 86_400_000;
  value = closedMarket.value;
  olderIndexMarkets = [market, market];
  compactedIndexes = [23, 61];
  lookups.length = 0;
  assert.deepEqual((await importForecastPair(link)).jupiter, { market, compacted: true, indexRetryAt: now + 61_000 });
  assert.deepEqual(lookups, [676, 676, 35, 35]);

  compactedIndexes = [[market], [market]];
  assert.deepEqual((await importForecastPair(link)).jupiter, { market, compacted: true });

  compactedIndexes = [23, [otherMarket]];
  accountReads = 0;
  await assert.rejects(importForecastPair(link), { status: 422, message: /Import the intended Jupiter market link/ });
  assert.equal(accountReads, 1);

  olderIndexMarkets = [market, otherMarket];
  unavailableMarket = otherMarket;
  compactedIndexes = [23, 61];
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 97 });

  olderIndexMarkets = [market];
  value = { ...closedMarket.value, data: [corrupt.toString("base64"), "base64"] };
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 61 });

  value = closedMarket.value;
  unavailableMarket = undefined;
  otherFullAccount = jupiterAccount(opensAt);
  olderIndexMarkets = [market, otherMarket];
  await assert.rejects(importForecastPair(link), { status: 422, message: /Import the intended Jupiter market link/ });

  olderIndexMarkets = [market];
  alternateFullMarkets = [otherMarket];
  await assert.rejects(importForecastPair(link), { status: 422, message: /Import the intended Jupiter market link/ });

  unavailableMarket = "4cSdaNzQtg8Dmf1BHypZr75TN33QhyEgPUzTJMqcQQ2w";
  olderIndexMarkets = [otherMarket, unavailableMarket];
  alternateFullMarkets = [];
  compactedIndexes = [[market], [market]];
  await assert.rejects(importForecastPair(link), { status: 422, message: /Several Jupiter markets/ });

  value = null;
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 97 });

  olderIndexMarkets = [market, unavailableMarket];
  beforeCompaction = jupiterAccount(opensAt);
  value = closedMarket.value;
  assert.deepEqual((await importForecastPair(link)).jupiter, { market, compacted: true, indexRetryAt: now + 97_000 });

  alternateFullMarkets = [otherMarket];
  lookups.length = 0;
  accountReads = 0;
  await assert.rejects(importForecastPair(link), { status: 422, message: /Several Jupiter markets/ });
  assert.deepEqual(lookups, [676, 676]);
  assert.equal(accountReads, 4);

  alternateFullMarkets = [];
  compactedIndexes = [23, 61];
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 97 });
});

test("checks live and upcoming catalog hints with the reserve index when the primary has no match", async t => {
  let now = opensAt * 1_000;
  let catalogMarket = market;
  let indexLimited = false;
  let alternateAvailable = false;
  let catalogFailure: { status: number; hint: string } | undefined;
  const filters: (string | null)[] = [];
  const indexReads: string[] = [];
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "gamma-api.polymarket.com") return catalogResponse();
    if (url.hostname === "lite-api.jup.ag") {
      filters.push(url.searchParams.get("filter"));
      if (catalogFailure) return new Response(null, {
        status: catalogFailure.status, headers: { "Retry-After": catalogFailure.hint },
      });
      return Response.json({ data: [{ markets: [{ provider: "bisonfi", marketPda: catalogMarket,
        openTime: opensAt, closeTime: opensAt + 900 }] }] });
    }
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === "getProgramAccounts") {
      indexReads.push(url.hostname);
      const alternate = url.hostname === "api.mainnet.solana.com";
      if (alternate && alternateAvailable) {
        return Response.json({ jsonrpc: "2.0", id, result: [{ pubkey: market }] });
      }
      return indexLimited
        ? new Response(null, { status: 429, headers: { "Retry-After": alternate ? "37" : "25" } })
        : Response.json({ jsonrpc: "2.0", id, result: [] });
    }
    assert.equal(method, "getAccountInfo");
    const value = jupiterAccount(params[0] === market ? opensAt : opensAt + 900);
    return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } });
  });

  await assert.rejects(importForecastPair(link), { status: 503, message: /lookup is temporarily unavailable/ });
  alternateAvailable = true;
  assert.equal((await importForecastPair(link)).jupiter.market, market);
  indexLimited = true;
  now -= 60_000;
  assert.equal((await importForecastPair(link)).jupiter.market, market);
  assert.deepEqual(filters, ["live", "live", "upcoming"]);

  now = (opensAt + 60) * 1_000;
  filters.length = 0;
  indexReads.length = 0;
  alternateAvailable = false;
  catalogFailure = { status: 429, hint: "61" };
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 61 });
  assert.deepEqual(filters, ["live"]);
  assert.deepEqual(indexReads, ["api.mainnet-beta.solana.com", "api.mainnet.solana.com"]);

  catalogFailure = { status: 429, hint: "-1" };
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 37 });
  catalogFailure = { status: 503, hint: "61" };
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 61 });
  catalogFailure = { status: 502, hint: "61" };
  await assert.rejects(importForecastPair(link), { status: 503, retryAfter: 37 });

  catalogFailure = { status: 429, hint: "61" };
  alternateAvailable = true;
  assert.equal((await importForecastPair(link)).jupiter.market, market);

  alternateAvailable = false;
  catalogFailure = undefined;
  indexLimited = false;
  catalogMarket = otherMarket;
  await assert.rejects(importForecastPair(link), { status: 503, message: /no finalized BTC/ });
});
