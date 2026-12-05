import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { forecastIssuer, importForecastPair, spotFeed } from "../lib/forecast-market";
import { ReviewError } from "../lib/review-error";

// What must hold whenever a Polymarket BTC 15-minute link is paired with a Jupiter Forecast market
// discovered from the indexes. Every stub answers immediately, so each case exercises the sequential
// source order (primary index, catalog, alternate index) without depending on timers.

const primary = "api.mainnet-beta.solana.com";
const alternate = "api.mainnet.solana.com";
const node = "solana-rpc.publicnode.com";
const jupiter = "lite-api.jup.ag";
const gamma = "gamma-api.polymarket.com";
const opensAt = Date.parse("2026-12-04T16:00:00Z") / 1_000;
const slug = `btc-updown-15m-${opensAt}`;
const link = `https://polymarket.com/event/${slug}`;
const condition = `0x${"b".repeat(64)}`;
const first = "BR2F9Dp8HhFySstzwLexWRX1NvcqAb3zsEWvbeeNHcPQ";
const second = "9FkthYcqkS5JzWsHLJx489DHKS4Wbfh8thYnRZ4NrdQL";
const third = "4zQZAnmoP2B767DHJ9MVhNx612w95REXAe8Z4RNdhsqd";
const names = { first, second, third } as const;
const ambiguous = "Several Jupiter markets match this window. Import the intended Jupiter market link.";
const unavailable = "Jupiter Forecast market lookup is temporarily unavailable.";
const missing = "Jupiter Forecast has no finalized BTC 15-minute market for this window yet.";
// Once the window has opened, a missing market is followed by the listing of the open accounts and, when it holds no
// market of the last day, by the walk over slices of the compacted accounts: eight slices that list nothing here.
const published = ["primary", ...Array<string>(8).fill("primary closed")];
// Shown only for a closed window when no source completed.
const closedGuidance = unavailable + " Paste the Jupiter Forecast market link for the same window.";
const closedMismatch = "The closed Jupiter Forecast candidate does not match this window. Import the intended Jupiter market link.";

type Reply = (id: unknown) => Response;
type Value = { data: string[]; owner: string; executable: boolean; lamports: number; rentEpoch: number; space?: number };
type Account = Partial<Record<"node" | "beta", Reply>>;
type Failure = { status: number; message: string; retryAfter: number | undefined };
type World = {
  now: number;
  sources: Partial<Record<"primary" | "catalog" | "alternate" | "primary closed" | "alternate closed", Reply>>;
  accounts: Partial<Record<keyof typeof names, Account>>;
  reads: string[];
  requests: { host: string; method: string; params: unknown }[];
  catalogs: { url: string; cache: string | undefined }[];
  faults: string[];
};

const json = (id: unknown, result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
const index = (...pubkeys: string[]): Reply => id => json(id, pubkeys.map(pubkey => ({ pubkey })));
const finalized = (value: unknown, slot = 477312160): Reply => id => json(id, { context: { slot }, value });
const status = (code: number, hint?: string): Reply => () => new Response(null, {
  status: code, ...(hint === undefined ? {} : { headers: { "Retry-After": hint } }),
});
const offline = (): Reply => () => { throw new TypeError("fetch failed"); };
const timedOut = (): Reply => () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
const rpcError = (code: number, message: string): Reply => id =>
  Response.json({ jsonrpc: "2.0", id, error: { code, message } });
const leg = (marketPda: string, {
  openTime = opensAt, closeTime = opensAt + 900, provider = "bisonfi",
}: { openTime?: number; closeTime?: number; provider?: string } = {}) => ({ provider, marketPda, openTime, closeTime });
const catalog = (...markets: object[]): Reply => () => Response.json({ data: [{ markets }] });

function account(layout: "market" | "compacted", window: number, change: (data: Buffer, value: Value) => void = () => {}) {
  const data = layout === "compacted" ? Buffer.alloc(35) : Buffer.alloc(676);
  data.write(layout === "compacted" ? "631933fea1b49493" : "dbbed53700e3c69a", 0, "hex");
  data[8] = 1;
  data.writeBigUInt64LE(BigInt(window), 9);
  if (layout === "compacted") {
    data.writeBigUInt64LE(477311382n, 17);               // compaction slot, at or before the read slot
    data.writeBigUInt64LE(BigInt(window + 3_600), 25);    // compaction time, after the close
  } else {
    data.write(spotFeed, 22, "hex");
    data.writeBigUInt64LE(BigInt(window + 900), 62);
  }
  const encoded = data.toString("base64");
  const value: Value = { data: [encoded, "base64"], owner: forecastIssuer, executable: false, lamports: 1,
    rentEpoch: 0, space: data.length };
  change(data, value);
  if (value.data[0] === encoded) value.data = [data.toString("base64"), "base64"];
  return value;
}

const market = (window = opensAt, change?: (data: Buffer, value: Value) => void) => finalized(account("market", window, change));
const compacted = (window = opensAt, change?: (data: Buffer, value: Value) => void) =>
  finalized(account("compacted", window, change));
const exact = () => ({ node: market() });
const stale = () => ({ node: market(opensAt + 900) });
const unreadable = (hint: string) => ({ node: status(429, hint), beta: status(429, hint) });
const foreignOwner = (_data: Buffer, value: Value) => { value.owner = "11111111111111111111111111111111"; };
const truncate = (_data: Buffer, value: Value) => {
  value.data = [Buffer.from(value.data[0], "base64").subarray(0, 100).toString("base64"), "base64"];
};
const shorten = (data: Buffer, value: Value) => {
  value.data = [data.subarray(0, 33).toString("base64"), "base64"];
};
// Consecutive reads of one account answer in turn; the last reply repeats.
const again = (...replies: Reply[]): Reply => id => (replies.length > 1 ? replies.shift() ?? replies[0] : replies[0])(id);

// The lookup keeps what it read of the issuer's listings for thirty seconds per process; a test starts without it.
const publishedMarkets = (globalThis as typeof globalThis & {
  aftlinePublishedJupiterMarkets?: { kept?: unknown; reading?: unknown };
}).aftlinePublishedJupiterMarkets!;
const forgetPublished = () => { publishedMarkets.kept = undefined; publishedMarkets.reading = undefined; };

function setup(t: TestContext, now: number): World {
  forgetPublished();
  const world: World = { now, sources: {}, accounts: {}, reads: [], requests: [], catalogs: [], faults: [] };
  t.mock.method(Date, "now", () => world.now);
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    try {
      return await respond(world, input, init);
    } catch (error) {
      // A malformed request is a test failure, not a simulated outage.
      if (!(error instanceof assert.AssertionError)) throw error;
      world.faults.push(error.message);
      return new Response(null, { status: 599 });
    }
  });
  return world;
}

async function respond(world: World, input: unknown, init?: RequestInit) {
  const url = new URL(String(input));
  if (url.hostname === gamma) {
    assert.equal(url.pathname, `/markets/slug/${slug}`);
    return Response.json({ slug, conditionId: condition, eventStartTime: new Date(opensAt * 1_000).toISOString(),
      endDate: new Date((opensAt + 900) * 1_000).toISOString(),
      resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomes: '["Up","Down"]' });
  }
  if (url.hostname === jupiter) {
    world.reads.push(`catalog:${url.searchParams.get("filter")}`);
    world.catalogs.push({ url: url.toString(), cache: init?.cache });
    return world.sources.catalog?.(null) ?? Response.json({ data: [] });
  }
  const { id, method, params } = JSON.parse(String(init?.body));
  world.requests.push({ host: url.hostname, method, params });
  if (method === "getProgramAccounts") {
    assert.ok(url.hostname === primary || url.hostname === alternate, `index read from ${url.hostname}`);
    const source = (url.hostname === primary ? "primary" : "alternate") as "primary" | "alternate";
    const name = (params[1].filters[0].dataSize === 35 ? `${source} closed` : source) as keyof World["sources"];
    world.reads.push(name);
    return world.sources[name]?.(id) ?? index()(id);
  }
  assert.equal(method, "getAccountInfo");
  const [name] = Object.entries(names).find(([, value]) => value === params[0]) ?? [];
  assert.ok(name, `unexpected account read of ${params[0]}`);
  const rpc = url.hostname === node ? "node" : "beta";
  assert.ok(rpc === "node" || url.hostname === primary, `account read from ${url.hostname}`);
  world.reads.push(`${name}@${rpc}`);
  const reply = world.accounts[name as keyof typeof names]?.[rpc] ?? assert.fail(`${name} has no ${rpc} reply`);
  return reply(id);
}

const pairFor = (jupiter: object) => ({
  opensAt, closesAt: opensAt + 900, jupiter, polymarket: { condition, slug },
});

// One import: exactly these reads in this order, then exactly this outcome.
async function check(world: World, reads: string[], expected: { pair: unknown } | { error: Failure }) {
  world.reads.length = 0;
  const result = await importForecastPair(link).then(pair => ({ pair }), (error: unknown) => ({ error }));
  assert.deepEqual(world.faults, []);
  assert.deepEqual(world.reads, reads);
  if (!("error" in expected)) {
    assert.ok("pair" in result, `unexpected ${JSON.stringify(result)}`);
    assert.deepEqual(result.pair, expected.pair);
    return;
  }
  assert.ok("error" in result && result.error instanceof ReviewError, `unexpected ${JSON.stringify(result)}`);
  const { status, message, retryAfter } = result.error;
  assert.deepEqual({ status, message, retryAfter }, expected.error);
}

test("asks every index and the catalog for exactly this window before trusting any listing", async t => {
  const world = setup(t, opensAt * 1_000);
  const query = {
    encoding: "base64", withContext: false, dataSlice: { offset: 0, length: 0 },
    filters: [
      { dataSize: 676 },
      { memcmp: { offset: 0, bytes: "dkokXHR3DTw", encoding: "base58" } },        // version 1 market discriminator
      { memcmp: { offset: 9, bytes: "NZNC2r1wXqR", encoding: "base58" } },         // this opening time
      { memcmp: { offset: 22, bytes: "14CUCU7nzYBAyBzfYqv5gTMy4WeBEYHzJMShRq3cez3", encoding: "base58" } },  // BTC/USD feed
    ],
  };
  const lookup = (source: string) => ({ host: source, method: "getProgramAccounts", params: [forecastIssuer, query] });
  await check(world, ["primary", "catalog:live", "alternate", ...published],
    { error: { status: 503, message: missing, retryAfter: undefined } });
  // The two exact queries come first; the listings of what the issuer published last follow.
  assert.deepEqual(world.requests.slice(0, 2), [lookup(primary), lookup(alternate)]);
  const events = "https://lite-api.jup.ag/prediction/v1/events?provider=bisonfi&category=crypto&tag=15m&includeMarkets=true&sortBy=beginAt";
  assert.deepEqual(world.catalogs, [{ cache: "no-store", url: `${events}&filter=live&sortDirection=desc&start=0&end=15` }]);

  world.now = (opensAt - 60) * 1_000;
  await check(world, ["primary", "catalog:upcoming", "alternate"], { error: { status: 503, message: missing, retryAfter: undefined } });
  assert.deepEqual(world.catalogs.at(-1), { cache: "no-store", url: `${events}&filter=upcoming&sortDirection=asc&start=0&end=15` });

  world.now = opensAt * 1_000;
  // The listed address is read at finalized commitment and confirmed by the exact reserve index.
  world.sources.catalog = catalog(leg(first));
  world.sources.alternate = index(first);
  world.accounts = { first: exact() };
  world.requests.length = 0;
  await check(world, ["primary", "catalog:live", "first@node", "alternate"], { pair: pairFor({ market: first }) });
  assert.deepEqual(world.requests, [
    lookup(primary),
    { host: node, method: "getAccountInfo", params: [first, { encoding: "base64" }] },
    lookup(alternate),
  ]);
});

test("treats the Jupiter catalog as hints and verifies each distinct listed market on chain", async t => {
  const world = setup(t, (opensAt + 60) * 1_000);

  // Mirrored legs of one event and a repeated event name one market, read once.
  world.sources.catalog = () => Response.json({ data: [{ markets: [leg(first), leg(first)] }, { markets: [leg(first)] }] });
  world.sources.alternate = index(first);
  world.accounts = { first: exact() };
  await check(world, ["primary", "catalog:live", "first@node", "alternate"], { pair: pairFor({ market: first }) });
  world.sources.alternate = undefined;

  // Two distinct listed markets that both verify for this window are a conflict, read no further.
  world.sources.catalog = catalog(leg(first), leg(second));
  world.accounts = { first: exact(), second: exact() };
  await check(world, ["primary", "catalog:live", "first@node", "second@node"],
    { error: { status: 422, message: ambiguous, retryAfter: undefined } });

  // Listings for other windows, other providers, or without an address are not candidates at all.
  world.sources.catalog = catalog(
    { ...leg(second), openTime: opensAt + 900 },
    { ...leg(second), closeTime: opensAt + 1_800 },
    leg(second, { provider: "polymarket" }),
    { ...leg(second), marketPda: "not-an-address" },
    { provider: "bisonfi", openTime: opensAt, closeTime: opensAt + 900 },
  );
  await check(world, ["primary", "catalog:live", "alternate", ...published],
    { error: { status: 503, message: missing, retryAfter: undefined } });
  world.sources.alternate = index(first);
  world.accounts = { first: exact() };
  await check(world, ["primary", "catalog:live", "alternate", "first@node"], { pair: pairFor({ market: first }) });
  world.sources.alternate = undefined;

  // A listing that matches by time but whose finalized account is for another window is not a conflict.
  world.sources.catalog = catalog(leg(second), leg(first));
  world.sources.alternate = index(first);
  world.accounts = { first: exact(), second: stale() };
  await check(world, ["primary", "catalog:live", "second@node", "first@node", "alternate"], { pair: pairFor({ market: first }) });
  world.sources.catalog = catalog(leg(second));
  world.sources.alternate = index(first);
  await check(world, ["primary", "catalog:live", "second@node", "alternate", "first@node"], { pair: pairFor({ market: first }) });

  // A partially read catalog can establish a conflict with a later source, and keeps its backoff otherwise.
  world.sources.catalog = catalog(leg(first), leg(second));
  world.accounts = { first: exact(), second: unreadable("47") };
  world.sources.alternate = index(third);
  world.accounts.third = exact();
  await check(world, ["primary", "catalog:live", "first@node", "second@node", "second@beta", "alternate", "third@node"],
    { error: { status: 422, message: ambiguous, retryAfter: undefined } });
  world.sources.alternate = index(first);
  await check(world, ["primary", "catalog:live", "first@node", "second@node", "second@beta", "alternate", "first@node"],
    { pair: pairFor({ market: first }) });
  world.sources.alternate = undefined;
  await check(world, ["primary", "catalog:live", "first@node", "second@node", "second@beta", "alternate"],
    { error: { status: 503, message: unavailable, retryAfter: 47 } });
});

test("accepts an exact candidate beside accounts for other windows, foreign owners, or other feeds", async t => {
  const world = setup(t, (opensAt + 60) * 1_000);
  for (const [label, other] of [
    ["another window", stale()],
    ["a foreign owner", { node: market(opensAt, foreignOwner), beta: market() }],
    ["another feed", { node: market(opensAt, data => { data[22] ^= 1; }) }],
    ["a foreign declared size", { node: market(opensAt, (data, value) => { truncate(data, value); value.space = 100; }) }],
  ] as const) {
    world.sources.primary = index(first, second);
    world.accounts = { first: exact(), second: other };
    await t.test(label, () => check(world, ["primary", "first@node", "second@node"], { pair: pairFor({ market: first }) }));
  }

  world.sources.primary = index(second, first);
  world.accounts = { first: exact(), second: stale() };
  await check(world, ["primary", "second@node", "first@node"], { pair: pairFor({ market: first }) });
});

test("does not accept from a source that has an unreadable candidate beside an exact one", async t => {
  const world = setup(t, (opensAt + 60) * 1_000);
  world.sources.primary = index(first, second);
  world.accounts = { first: exact(), second: { node: market(opensAt, truncate), beta: market(opensAt, truncate) } };

  world.sources.alternate = index(first);
  await check(world, ["primary", "first@node", "second@node", "second@beta", "catalog:live", "alternate", "first@node"],
    { pair: pairFor({ market: first }) });

  world.sources.alternate = undefined;
  await check(world, ["primary", "first@node", "second@node", "second@beta", "catalog:live", "alternate"],
    { error: { status: 503, message: unavailable, retryAfter: undefined } });
});

test("finishes an unreadable account from the reserve RPC before judging a candidate", async t => {
  const world = setup(t, (opensAt + 60) * 1_000);
  world.sources.primary = index(first);
  const undeclared = (data: Buffer, value: Value) => { truncate(data, value); delete value.space; };
  for (const [label, firstAccount] of [
    ["truncated data", { node: market(opensAt, truncate) }],
    ["truncated data without a declared size", { node: market(opensAt, undeclared) }],
    ["a rate limited reply", { node: status(429, "7") }],
    ["a missing account", { node: finalized(null) }],
  ] as const) {
    world.accounts = { first: { ...firstAccount, beta: market() } };
    await t.test(label, () => check(world, ["primary", "first@node", "first@beta"], { pair: pairFor({ market: first }) }));
  }

  world.accounts = { first: { node: market(opensAt, truncate), beta: market(opensAt, truncate) } };
  await check(world, ["primary", "first@node", "first@beta", "catalog:live", "alternate"],
    { error: { status: 503, message: unavailable, retryAfter: undefined } });
  world.accounts = { first: { node: market(opensAt, truncate), beta: status(429, "9") } };
  await check(world, ["primary", "first@node", "first@beta", "catalog:live", "alternate"],
    { error: { status: 503, message: unavailable, retryAfter: 9 } });

  // A supported-layout conflict ends the read: the reserve RPC is not asked for a second opinion.
  world.accounts = { first: { node: market(opensAt, foreignOwner), beta: market() } };
  // The primary index answers the open listing without account data: that read fails and nothing more is read.
  await check(world, ["primary", "first@node", "catalog:live", "alternate", "primary"],
    { error: { status: 503, message: missing, retryAfter: undefined } });
});

test("resolves one compacted candidate for a closed window and rejects anything else", async t => {
  const world = setup(t, (opensAt + 1_200) * 1_000);
  const searches = ["primary", "alternate", "primary closed", "alternate closed"];
  const compactedPair = (extra: object = {}) => pairFor({ market: first, compacted: true, ...extra });

  world.sources["primary closed"] = index(first, first);
  world.sources["alternate closed"] = index(first);
  world.accounts = { first: { node: compacted() } };
  await check(world, [...searches, "first@node"], { pair: compactedPair() });

  // A second distinct compacted listing is an ambiguity decided on the index alone; no account is read.
  world.sources["primary closed"] = index(first, second);
  await check(world, searches, { error: { status: 422, message: ambiguous, retryAfter: undefined } });

  world.sources["primary closed"] = undefined;
  world.sources["alternate closed"] = index(second);
  for (const [label, account, message] of [
    ["another window", { node: compacted(opensAt + 900) }, closedMismatch],
    ["a foreign owner", { node: compacted(opensAt, foreignOwner) }, "The address is not a Jupiter Forecast market."],
  ] as const) {
    world.accounts = { second: account };
    await t.test(label, () => check(world, [...searches, "second@node"],
      { error: { status: 422, message, retryAfter: undefined } }));
  }

  world.accounts = { second: { node: compacted(opensAt, shorten), beta: compacted(opensAt, shorten) } };
  await check(world, [...searches, "second@node", "second@beta"],
    { error: { status: 503, message: unavailable, retryAfter: undefined } });
  world.accounts = { second: unreadable("17") };
  await check(world, [...searches, "second@node", "second@beta"],
    { error: { status: 503, message: unavailable, retryAfter: 17 } });

  // A failed compacted index leaves its backoff on an accepted candidate.
  world.sources["alternate closed"] = index(first);
  world.sources["primary closed"] = status(429, "23");
  world.accounts = { first: { node: compacted() } };
  await check(world, [...searches, "first@node"], { pair: compactedPair({ indexRetryAt: world.now + 23_000 }) });

  // A compacted account seen beside an unreadable candidate is not trusted: the unique compacted
  // listing is read again, and that read decides.
  world.sources.primary = index(first, second);
  world.accounts = { first: { node: again(compacted(), status(429, "17")), beta: status(429, "17") }, second: unreadable("97") };
  await check(world, ["primary", "first@node", "second@node", "second@beta", "alternate", "primary closed", "alternate closed",
    "first@node", "first@beta"], { error: { status: 503, message: unavailable, retryAfter: 97 } });
  world.accounts = { first: { node: again(compacted(), compacted(opensAt + 900)), beta: compacted(opensAt + 900) },
    second: unreadable("97") };
  await check(world, ["primary", "first@node", "second@node", "second@beta", "alternate", "primary closed", "alternate closed",
    "first@node"], { error: { status: 422, message: closedMismatch, retryAfter: undefined } });

  // While the window is still live a compacted account is neither a match nor a conflict.
  world.now = (opensAt + 60) * 1_000;
  world.sources = { primary: index(first) };
  // The primary index answers the open listing without account data: that read fails and nothing more is read.
  await check(world, ["primary", "first@node", "catalog:live", "alternate", "primary"],
    { error: { status: 503, message: missing, retryAfter: undefined } });
});

test("reports the strongest Retry-After when every source is rate limited", async t => {
  const world = setup(t, (opensAt + 60) * 1_000);
  const limited = (...hints: string[]) => {
    world.sources = { primary: status(429, hints[0]), catalog: status(429, hints[1]), alternate: status(429, hints[2]) };
  };
  for (const [hints, retryAfter] of [
    [["61", "5", "37"], 61], [["5", "37", "61"], 61], [["0", "0", "0"], 0], [["61", "-1", "soon"], 61],
  ] as const) {
    limited(...hints);
    await t.test(hints.join("/"), () => check(world, ["primary", "catalog:live", "alternate"],
      { error: { status: 503, message: unavailable, retryAfter } }));
  }
  for (const [sources, retryAfter] of [
    [[status(503, "61"), status(429, "5"), status(503, "37")], 61],
    [[status(502, "61"), status(500, "61"), status(504, "61")], undefined],
    [[status(429, "61"), status(404, "5"), status(403, "37")], 61],
    [[status(429, "61"), status(503), status(429, "37")], 61],
  ] as const) {
    world.sources = { primary: sources[0], catalog: sources[1], alternate: sources[2] };
    await check(world, ["primary", "catalog:live", "alternate"],
      { error: { status: 503, message: unavailable, retryAfter } });
  }

  // A closed window has no catalog; both compacted searches contribute to the same backoff.
  world.now = (opensAt + 1_200) * 1_000;
  world.sources = { primary: status(429, "41"), alternate: status(429, "23"),
    "primary closed": status(429, "72"), "alternate closed": status(429, "17") };
  await check(world, ["primary", "alternate", "primary closed", "alternate closed"],
    { error: { status: 503, message: closedGuidance, retryAfter: 72 } });
});

test("treats transport failures and unreadable replies as unavailable without a retry hint", async t => {
  const world = setup(t, (opensAt + 60) * 1_000);
  const expected: { error: Failure } = { error: { status: 503, message: unavailable, retryAfter: undefined } };
  for (const [label, failure] of [
    ["a dropped connection", offline], ["a timeout", timedOut],
    ["a JSON-RPC error", () => rpcError(-32602, "Invalid params")],
    ["a server error without Retry-After", () => status(502)],
  ] as const) {
    world.sources = { primary: failure(), catalog: failure(), alternate: failure() };
    await t.test(label, () => check(world, ["primary", "catalog:live", "alternate"], expected));
  }

  world.sources = { primary: index(first) };
  world.accounts = { first: { node: offline(), beta: offline() } };
  await check(world, ["primary", "first@node", "first@beta", "catalog:live", "alternate"], expected);

  for (const body of [(): Reply => () => Response.json({ data: null }), (): Reply => () => new Response("<html>"),
    (): Reply => () => Response.json([])]) {
    world.sources = { catalog: body() };
    await check(world, ["primary", "catalog:live", "alternate"], expected);
  }

  world.now = (opensAt + 1_200) * 1_000;
  world.sources = { primary: offline(), alternate: offline() };
  await check(world, ["primary", "alternate", "primary closed", "alternate closed"],
    { error: { status: 503, message: closedGuidance, retryAfter: undefined } });
});

test("reports a missing market only after every source answered, using the sources for that window age", async t => {
  const world = setup(t, (opensAt + 60) * 1_000);
  const live = ["primary", "catalog:live", "alternate"];
  const upcoming = ["primary", "catalog:upcoming", "alternate"];
  const closed = ["primary", "alternate", "primary closed", "alternate closed"];
  for (const [offset, reads, status] of [
    [-300, upcoming, 503], [-301, ["primary", "alternate"], 404], [0, [...live, ...published], 503],
    [899, [...live, ...published], 503], [900, [...closed, ...published], 503], [1_199, [...closed, ...published], 503],
    [1_200, [...closed, ...published], 404],
  ] as const) {
    world.now = (opensAt + offset) * 1_000;
    forgetPublished();
    await t.test(`opensAt ${offset < 0 ? "-" : "+"}${Math.abs(offset)}`, () => check(world, [...reads],
      { error: { status, message: missing, retryAfter: undefined } }));
  }

  // One source that did not answer turns a missing market into an outage.
  world.now = (opensAt + 60) * 1_000;
  world.sources.alternate = status(503);
  await check(world, ["primary", "catalog:live", "alternate"],
    { error: { status: 503, message: unavailable, retryAfter: undefined } });
  world.sources = { "alternate closed": offline() };
  world.now = (opensAt + 1_200) * 1_000;
  await check(world, closed, { error: { status: 503, message: unavailable, retryAfter: undefined } });
});
