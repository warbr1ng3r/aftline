import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { forecastIssuer, importForecastPair, spotFeed } from "../lib/forecast-market";

const market = "4cSdaNzQtg8Dmf1BHypZr75TN33QhyEgPUzTJMqcQQ2w";
const otherMarket = "Dh5J4WwvwoS9qDsG5Jed2stCPuffYccj3YvLqSEgVcr";
const staleMarket = "3E3psjpTPDNMynJ2bsDVbPCNEmDTnBBwk95xUyJXZVtw";
const opensAt = 1796325300;
const closesAt = opensAt + 900;
const slug = `btc-updown-15m-${opensAt}`;
const link = `https://polymarket.com/event/${slug}`;
const condition = `0x${"a".repeat(64)}`;
const unavailable = "Jupiter Forecast market lookup is temporarily unavailable.";
const ambiguous = "Several Jupiter markets match this window. Import the intended Jupiter market link.";
const pair = (jupiter: object) => ({ opensAt, closesAt, jupiter, polymarket: { condition, slug } });

function jupiterAccount(window: number, owner: string = forecastIssuer) {
  const data = Buffer.alloc(676);
  data.write("dbbed53700e3c69a", 0, "hex");
  data[8] = 1;
  data.writeBigUInt64LE(BigInt(window), 9);
  data.write(spotFeed, 22, "hex");
  data.writeBigUInt64LE(BigInt(window + 900), 62);
  return { data: [data.toString("base64"), "base64"], owner, executable: false, lamports: 1, rentEpoch: 0, space: 676 };
}

// The issuer's 35-byte CloseMarket2 layout keeps the opening time and the compaction coordinates.
function closedAccount(window: number) {
  const data = Buffer.alloc(35);
  data.write("631933fea1b49493", 0, "hex");
  data[8] = 1;
  data.writeBigUInt64LE(BigInt(window), 9);
  data.writeBigUInt64LE(477_311_382n, 17);
  data.writeBigUInt64LE(BigInt(window + 900), 25);
  return { data: [data.toString("base64"), "base64"], owner: forecastIssuer, executable: false, lamports: 1, rentEpoch: 0, space: 35 };
}

// One scripted answer per request. Time only passes when a test advances the mocked clock.
type Answer = (id: number, signal: AbortSignal | undefined) => Response | Promise<Response>;
const json = (body: unknown) => Object.assign(Response.json(body), { json: async () => body });
// Like a real fetch, it never answers and rejects as soon as its request is aborted.
const silent: Answer = (_, signal) => new Promise<Response>((_, reject) => {
  signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
});
const failure = (status: number, retryAfter?: string): Answer => () => new Response(null, {
  status, headers: retryAfter === undefined ? undefined : { "Retry-After": retryAfter },
});
const listed = (...candidates: string[]): Answer => id =>
  json({ jsonrpc: "2.0", id, result: candidates.map(pubkey => ({ pubkey })) });
const catalogListing = (...candidates: string[]): Answer => () => json({ data: [{ markets: candidates.map(marketPda => ({
  provider: "bisonfi", marketPda, openTime: opensAt, closeTime: closesAt,
})) }] });
const account = (window: number): Answer => id =>
  json({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: jupiterAccount(window) } });
const compacted = (window: number): Answer => id =>
  json({ jsonrpc: "2.0", id, result: { context: { slot: 477_312_620 }, value: closedAccount(window) } });
const scripted = Symbol();
// Answers after a mocked delay even if the request was aborted meanwhile: a reply arriving too late.
const after = (ms: number, answer: Answer): Answer => async (id, signal) => {
  await new Promise<void>(resolve => setTimeout(resolve, ms, scripted));
  return answer(id, signal);
};

type Script = {
  primary?: Answer; catalog?: Answer; alternate?: Answer; compacted?: Answer; accounts?: Record<string, Answer>;
};
const names: Record<string, string> = { [market]: "market", [otherMarket]: "other", [staleMarket]: "stale" };

function network(t: TestContext, script: Script) {
  const requests: string[] = [];
  const signals = new Map<string, AbortSignal | undefined>();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // The lookup's own timers are tracked apart from the scripted answers; a timer is a budget.
  const armed = new Set<{ timer: ReturnType<typeof setTimeout> }>();
  let budgets = 0;
  const { setTimeout: schedule, clearTimeout: cancel } = globalThis;
  Object.assign(globalThis, {
    setTimeout: (callback: () => void, ms?: number, ...args: unknown[]) => {
      if (args[0] === scripted) return schedule(callback, ms);
      const handle = { timer: schedule(() => { armed.delete(handle); callback(); }, ms) };
      armed.add(handle);
      budgets++;
      return handle;
    },
    clearTimeout: (handle: { timer: ReturnType<typeof setTimeout> } | undefined) => {
      if (handle) armed.delete(handle);
      cancel(handle?.timer);
    },
  });
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname } = new URL(String(input));
    let [label, answer]: [string, Answer] = ["Polymarket", () => json({
      slug, conditionId: condition, eventStartTime: new Date(opensAt * 1_000).toISOString(),
      endDate: new Date(closesAt * 1_000).toISOString(),
      resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomes: '["Up","Down"]',
    })];
    if (hostname === "lite-api.jup.ag") [label, answer] = ["Jupiter catalog", script.catalog!];
    else if (hostname !== "gamma-api.polymarket.com") {
      const { id, method, params } = JSON.parse(String(init?.body));
      if (method === "getProgramAccounts") {
        const primary = hostname === "api.mainnet-beta.solana.com";
        const closed = params[1].filters[0].dataSize === 35;
        [label, answer] = [`${primary ? "primary" : "alternate"} index${closed ? " compacted" : ""}`,
          (closed ? script.compacted ?? listed() : primary ? script.primary : script.alternate)!];
      } else {
        assert.equal(method, "getAccountInfo");
        label = `${hostname === "solana-rpc.publicnode.com" ? "account" : "reserve account"} ${names[params[0]] ?? params[0]}`;
        answer = script.accounts?.[params[0]]!;
      }
    }
    const signal = init?.signal ?? undefined;
    requests.push(label);
    signals.set(label, signal);
    signal?.addEventListener("abort", () => requests.push(`${label} aborted`), { once: true });
    return answer(0, signal);
  });
  // Pending work issues its requests first, as it would before any real timer; then the tick's work runs
  // until it waits on the clock again.
  const advance = async (ms: number) => {
    await setImmediate();
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  // Whatever a failed assertion left waiting settles under this test's network, not a later one.
  t.after(() => advance(3_600_000));
  return { requests, armed, budgets: () => budgets, signal: (label: string) => signals.get(label), advance };
}

function start() {
  let state = "pending";
  const importing = importForecastPair(link);
  importing.then(() => { state = "fulfilled"; }, () => { state = "rejected"; });
  return { importing, state: () => state };
}

const live = (t: TestContext) => t.mock.method(Date, "now", () => (opensAt + 60) * 1_000);
const started = ["primary index", "Polymarket"];
const cutOff = [...started, "primary index aborted"];

test("cuts a silent primary off and asks the exact reserve to confirm the catalog match", async t => {
  live(t);
  const net = network(t, {
    primary: silent, catalog: catalogListing(market), alternate: listed(market), accounts: { [market]: account(opensAt) },
  });
  const lookup = start();
  await net.advance(499);
  assert.deepEqual(net.requests, started);
  assert.equal(net.signal("primary index")?.aborted, false);
  await net.advance(1);
  assert.equal(lookup.state(), "fulfilled");
  assert.equal(net.signal("primary index")?.aborted, true, "the primary index request is aborted at its budget");
  assert.deepEqual(net.requests, [...cutOff, "Jupiter catalog", "account market", "alternate index"]);
  assert.deepEqual(await lookup.importing, pair({ market }));
  // Every count of budgets includes the hedge timer of the account read.
  assert.equal(net.budgets(), 3, "one budget each for the primary index and the catalog, none for the alternate");
  assert.equal(net.armed.size, 0, "no timer is pending once the lookup returned");
});

test("leaves a source that answers within its budget as today, even when its verification outlasts the budget", async t => {
  live(t);
  const net = network(t, {
    primary: after(300, listed(market)), catalog: catalogListing(market), alternate: listed(market),
    accounts: { [market]: after(600, account(opensAt)) },
  });
  const requests = [...started, "account market"];
  const lookup = start();
  await net.advance(300);
  assert.deepEqual(net.requests, requests);
  assert.equal(lookup.state(), "pending");
  await net.advance(200);
  assert.equal(lookup.state(), "pending");
  await net.advance(400);
  assert.equal(lookup.state(), "fulfilled");
  assert.deepEqual(await lookup.importing, pair({ market }));
  assert.equal(net.signal("primary index")?.aborted, false);
  await net.advance(60_000);
  assert.deepEqual(net.requests, requests);
  assert.equal(net.signal("primary index")?.aborted, false);
});

test("consults the alternate index alone once a closed window's primary index is cut off", async t => {
  t.mock.method(Date, "now", () => closesAt * 1_000);
  const net = network(t, {
    primary: silent, catalog: catalogListing(market), alternate: listed(market), accounts: { [market]: account(opensAt) },
  });
  const lookup = start();
  await net.advance(499);
  assert.deepEqual(net.requests, started);
  await net.advance(1);
  assert.equal(lookup.state(), "fulfilled", "the lookup is still pending after the primary index's budget expired");
  assert.deepEqual(await lookup.importing, pair({ market }));
  assert.deepEqual(net.requests, [...cutOff, "alternate index", "account market"]);
});

test("cuts a silent catalog off at its own budget after an empty primary index", async t => {
  live(t);
  const net = network(t, {
    primary: listed(), catalog: silent, alternate: listed(market), accounts: { [market]: account(opensAt) },
  });
  const requests = [...started, "Jupiter catalog"];
  const lookup = start();
  await net.advance(0);
  assert.deepEqual(net.requests, requests);
  await net.advance(500);
  assert.equal(lookup.state(), "pending");
  assert.equal(net.signal("Jupiter catalog")?.aborted, false, "an index's budget would have expired here");
  await net.advance(1_499);
  assert.equal(lookup.state(), "pending");
  assert.equal(net.signal("Jupiter catalog")?.aborted, false);
  await net.advance(1);
  assert.equal(lookup.state(), "fulfilled", "the catalog is cut off 2 000 ms after it began");
  assert.equal(net.signal("Jupiter catalog")?.aborted, true);
  assert.deepEqual(await lookup.importing, pair({ market }));
  assert.deepEqual(net.requests, [...requests, "Jupiter catalog aborted", "alternate index", "account market"]);
});

test("reports every source failing without waiting for a silent primary index to time out on its own", async t => {
  live(t);
  const net = network(t, { primary: silent, catalog: failure(503, "61"), alternate: failure(503, "37") });
  const requests = [...cutOff, "Jupiter catalog", "alternate index"];
  const lookup = start();
  await net.advance(499);
  assert.deepEqual(net.requests, started);
  assert.equal(lookup.state(), "pending");
  await net.advance(1);
  assert.equal(lookup.state(), "rejected", "the lookup settles once the alternate index fails");
  await assert.rejects(lookup.importing, { status: 503, message: unavailable, retryAfter: 61 });
  assert.deepEqual(net.requests, requests);
});

test("rejects a catalog listing, consulted after the primary index was cut off, that verifies two exact markets", async t => {
  live(t);
  const net = network(t, {
    primary: silent, catalog: catalogListing(market, otherMarket), alternate: silent,
    accounts: { [market]: account(opensAt), [otherMarket]: account(opensAt) },
  });
  const lookup = start();
  await net.advance(500);
  assert.equal(lookup.state(), "rejected");
  await assert.rejects(lookup.importing, { status: 422, message: ambiguous, retryAfter: undefined });
  assert.deepEqual(net.requests, [...cutOff, "Jupiter catalog", "account market", "account other"]);
});

test("never accepts a stale catalog listing consulted after the primary index was cut off", async t => {
  live(t);
  const net = network(t, {
    primary: silent, catalog: catalogListing(staleMarket), alternate: listed(market),
    accounts: { [staleMarket]: account(opensAt + 900), [market]: account(opensAt) },
  });
  const lookup = start();
  await net.advance(500);
  assert.equal(lookup.state(), "fulfilled");
  assert.deepEqual(await lookup.importing, pair({ market }));
  assert.deepEqual(net.requests, [...cutOff, "Jupiter catalog", "account stale", "alternate index", "account market"]);
});

test("keeps a rate-limited catalog candidate's Retry-After over a smaller one from the alternate index", async t => {
  live(t);
  const net = network(t, {
    primary: silent, catalog: catalogListing(market), alternate: failure(503, "23"),
    accounts: { [market]: failure(429, "72") },
  });
  const lookup = start();
  await net.advance(500);
  assert.equal(lookup.state(), "rejected");
  await assert.rejects(lookup.importing, { status: 503, message: unavailable, retryAfter: 72 });
  assert.deepEqual(net.requests, [...cutOff, "Jupiter catalog", "account market", "reserve account market", "alternate index"]);
});

test("takes a source answering before its budget and cuts it off at the budget itself", async t => {
  live(t);
  const script: Script = {
    primary: after(499, listed(market)), catalog: catalogListing(otherMarket), alternate: listed(otherMarket),
    accounts: { [market]: account(opensAt), [otherMarket]: account(opensAt) },
  };
  const net = network(t, script);
  // One millisecond inside the budget: today's path.
  const lookup = start();
  await net.advance(498);
  assert.deepEqual(net.requests, started);
  assert.equal(lookup.state(), "pending");
  await net.advance(1);
  assert.equal(lookup.state(), "fulfilled");
  assert.deepEqual(await lookup.importing, pair({ market }));
  assert.deepEqual(net.requests, [...started, "account market"]);
  await net.advance(60_000);
  assert.deepEqual(net.requests, [...started, "account market"]);
  assert.equal(net.signal("primary index")?.aborted, false);

  // At the budget itself: aborted and counted as failed, so the next source takes its turn in order.
  net.requests.length = 0;
  script.primary = after(500, listed(market));
  const second = start();
  await net.advance(500);
  assert.equal(second.state(), "fulfilled");
  assert.equal(net.signal("primary index")?.aborted, true);
  assert.deepEqual(await second.importing, pair({ market: otherMarket }));
  assert.deepEqual(net.requests, [...cutOff, "Jupiter catalog", "account other", "alternate index"]);
});

test("never budgets the last source", async t => {
  live(t);
  const net = network(t, {
    primary: failure(503), catalog: failure(503), alternate: after(700, listed(market)),
    accounts: { [market]: account(opensAt) },
  });
  const requests = [...started, "Jupiter catalog", "alternate index"];
  const lookup = start();
  await net.advance(0);
  assert.deepEqual(net.requests, requests);
  assert.equal(net.budgets(), 2, "only the primary index and the catalog got a budget");
  assert.equal(net.armed.size, 0, "no timer is armed while the alternate index is awaited");
  await net.advance(500);
  assert.equal(lookup.state(), "pending", "an index's budget would have cut the alternate index off here");
  assert.equal(net.signal("alternate index")?.aborted, false);
  await net.advance(200);
  assert.equal(lookup.state(), "fulfilled");
  assert.deepEqual(await lookup.importing, pair({ market }));
  await net.advance(60_000);
  assert.deepEqual(net.requests, [...requests, "account market"]);
  assert.equal(net.signal("alternate index")?.aborted, false);
});

test("leaves no timer behind once the lookup has settled", async t => {
  live(t);
  const net = network(t, {
    primary: after(300, listed()), catalog: after(1_500, catalogListing(market)), alternate: listed(market),
    accounts: { [market]: account(opensAt) },
  });
  const requests = [...started, "Jupiter catalog", "account market", "alternate index"];
  const lookup = start();
  // The catalog begins at 300 ms and answers 1 500 ms later, inside its own 2 000 ms budget.
  await net.advance(300);
  assert.deepEqual(net.requests, [...started, "Jupiter catalog"]);
  assert.equal(lookup.state(), "pending");
  await net.advance(1_500);
  assert.equal(lookup.state(), "fulfilled");
  assert.deepEqual(await lookup.importing, pair({ market }));
  assert.deepEqual(net.requests, requests);
  assert.equal(net.budgets(), 3);
  assert.equal(net.armed.size, 0);
  await net.advance(60_000);
  assert.deepEqual(net.requests, requests, "nothing is aborted and nothing is requested after the lookup settled");
  assert.equal(net.signal("primary index")?.aborted, false);
  assert.equal(net.signal("Jupiter catalog")?.aborted, false);
});

test("rejects two exact matches even when the catalog lists only one after the primary times out", async t => {
  live(t);
  const net = network(t, {
    primary: after(3_000, listed(market, otherMarket)), catalog: catalogListing(market), alternate: listed(market, otherMarket),
    accounts: { [market]: account(opensAt), [otherMarket]: account(opensAt) },
  });
  const requests = [...cutOff, "Jupiter catalog", "account market", "alternate index", "account other"];
  const lookup = start();
  await net.advance(500);
  assert.equal(lookup.state(), "rejected");
  await assert.rejects(lookup.importing, { status: 422, message: ambiguous, retryAfter: undefined });
  assert.deepEqual(net.requests, requests);
  await net.advance(2_500);
  await net.advance(60_000);
  assert.deepEqual(net.requests, requests, "the cut-off primary index answers late and reads no account");
  assert.equal(net.armed.size, 0);
});

test("keeps a catalog match pending when the exact reserve is empty or unavailable", async t => {
  live(t);
  const script: Script = {
    primary: silent, catalog: catalogListing(market), alternate: listed(),
    accounts: { [market]: account(opensAt) },
  };
  const net = network(t, script);
  for (const [alternate, retryAfter] of [[listed(), undefined], [failure(429, "37"), 37]] as const) {
    script.alternate = alternate;
    net.requests.length = 0;
    const lookup = start();
    await net.advance(500);
    await assert.rejects(lookup.importing, { status: 503, message: unavailable, retryAfter });
    assert.deepEqual(net.requests, [...cutOff, "Jupiter catalog", "account market", "alternate index"]);
  }
});

test("counts a cut-off source as failed for the rest of the lookup", async t => {
  live(t);
  const net = network(t, { primary: silent, catalog: catalogListing(), alternate: listed() });
  const lookup = start();
  await net.advance(500);
  assert.equal(lookup.state(), "rejected");
  await assert.rejects(lookup.importing, { status: 503, message: unavailable, retryAfter: undefined });
  assert.deepEqual(net.requests, [...cutOff, "Jupiter catalog", "alternate index"]);
});

test("still runs the unbudgeted compacted searches of a closed window after cutting its primary index off", async t => {
  t.mock.method(Date, "now", () => closesAt * 1_000);
  const net = network(t, {
    primary: silent, alternate: listed(), compacted: listed(market), accounts: { [market]: compacted(opensAt) },
  });
  const lookup = start();
  await net.advance(500);
  assert.equal(lookup.state(), "fulfilled");
  assert.deepEqual(await lookup.importing, pair({ market, compacted: true }));
  assert.deepEqual(net.requests, [
    ...cutOff, "alternate index", "primary index compacted", "alternate index compacted", "account market",
  ]);
  assert.equal(net.budgets(), 2, "the primary index's budget and the account read's hedge timer");
});
