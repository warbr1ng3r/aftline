import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { forecastIssuer, importForecastPair, spotFeed } from "../lib/forecast-market";

// A window without a Jupiter Forecast market, once that window has opened: what the issuer published last, read from
// one indexed listing per account layout under a budget of its own. Every number below was measured on 2026-12-05:
// the 15-minute series ended with the market that opened at 06:30 UTC, the BTC 5-minute series shares the layout
// and stores its open time in units of 10^-4 s, and a closed market is compacted about 24 hours after its close.

const market = "4cSdaNzQtg8Dmf1BHypZr75TN33QhyEgPUzTJMqcQQ2w";
const other = "Dh5J4WwvwoS9qDsG5Jed2stCPuffYccj3YvLqSEgVcr";
const third = "3E3psjpTPDNMynJ2bsDVbPCNEmDTnBBwk95xUyJXZVtw";
const last = "7JEvK54yYja3PR3QdM2BAJybAJF5kL8CoHtgwh2R5HhL";
const before = "AYdvtVKqVzfdxTsJrZSA37LTQZU6Tz6jLatNPQkvuANR";
const stray = "69UUvj4GBMkzTts2BDm1vfHqnxdpYqbB7wQcm6HzqDsK";
const names: Record<string, string> = { [market]: "market" };
const opensAt = 1796456700;     // the window of 07:45–08:00 UTC on 2026-12-05
const latest = 1796452200;      // the window that opened at 06:30 UTC that day
const condition = `0x${"a".repeat(64)}`;
const missing = "Jupiter Forecast has no finalized BTC 15-minute market for this window yet.";
const since = (opened: string, day: string, checked: string) => "Jupiter Forecast has published no BTC 15-minute " +
  `market since the window that opened at ${opened} UTC on ${day} (checked at ${checked} UTC).`;
const linkFor = (window: number) => `https://polymarket.com/event/btc-updown-15m-${window}`;
const noFinding = { message: missing, retryAfter: undefined, latestOpensAt: undefined };

function jupiterAccount(window: number) {
  const data = Buffer.alloc(676);
  data.write("dbbed53700e3c69a", 0, "hex");
  data[8] = 1;
  data.writeBigUInt64LE(BigInt(window), 9);
  data.write(spotFeed, 22, "hex");
  data.writeBigUInt64LE(BigInt(window + 900), 62);
  return { data: [data.toString("base64"), "base64"], owner: forecastIssuer, executable: false, lamports: 1, rentEpoch: 0, space: 676 };
}

// One row of the open listing: bytes 8–70 of a 676-byte account, the layout version, the opening time and the
// closing time. The 5-minute series keeps its closing time in seconds.
const open = (pubkey: string, { version = 1, opens, closes = opens + 900 }: { version?: number; opens: number; closes?: number }) => {
  const bytes = Buffer.alloc(62);
  bytes[0] = version;
  bytes.writeBigUInt64LE(BigInt(opens), 1);
  bytes.writeBigUInt64LE(BigInt(closes), 54);
  return { pubkey, account: { data: [bytes.toString("base64"), "base64"] } };
};
const quarter = (pubkey: string, window: number) => open(pubkey, { opens: window });
const fiveMinutes = (pubkey: string, window: number) => open(pubkey, { opens: window * 10_000 + 300, closes: window + 300 });
// One row of the compacted listing: bytes 8–17 of a 35-byte account, the layout version and the opening time.
const compactedRow = (pubkey: string, window: number, version = 1) => {
  const bytes = Buffer.alloc(9);
  bytes[0] = version;
  bytes.writeBigUInt64LE(BigInt(window), 1);
  return { pubkey, account: { data: [bytes.toString("base64"), "base64"] } };
};
const shortRow = (pubkey: string, length: number) => ({ pubkey, account: { data: [Buffer.alloc(length).toString("base64"), "base64"] } });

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
const listed = (...rows: object[]): Answer => id => json({ jsonrpc: "2.0", id, result: rows });
const indexed = (...pubkeys: string[]) => listed(...pubkeys.map(pubkey => ({ pubkey })));
const account = (window: number): Answer => id =>
  json({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: jupiterAccount(window) } });

type Script = {
  now: number;
  // The exact searches of the requested window, by index; each answers that nothing is listed unless scripted.
  exact?: Partial<Record<"primary exact" | "alternate exact" | "primary compacted exact" | "alternate compacted exact", Answer>>;
  // The listings of what the issuer published last; each answers that nothing is listed unless scripted.
  published?: Answer;
  compacted?: Answer;
  accounts?: Record<string, Answer>;
};

function network(t: TestContext, script: Script) {
  const requests: string[] = [];
  const index: { label: string; host: string; params: unknown }[] = [];
  const signals = new Map<string, AbortSignal | undefined>();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // The lookup's own timers are tracked apart: a timer is a budget or a hedge.
  const armed = new Set<{ timer: ReturnType<typeof setTimeout> }>();
  let budgets = 0;
  const { setTimeout: schedule, clearTimeout: cancel } = globalThis;
  Object.assign(globalThis, {
    setTimeout: (callback: () => void, ms?: number) => {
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
  t.mock.method(Date, "now", () => script.now * 1_000);
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const { hostname, pathname } = new URL(String(input));
    const slug = pathname.split("/").at(-1)!;
    const opens = Number(slug.split("-").at(-1));
    let [label, answer]: [string, Answer] = ["Polymarket", () => json({
      slug, conditionId: condition, eventStartTime: new Date(opens * 1_000).toISOString(),
      endDate: new Date((opens + 900) * 1_000).toISOString(),
      resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomes: '["Up","Down"]',
    })];
    if (hostname === "lite-api.jup.ag") [label, answer] = ["Jupiter catalog", () => json({ data: [] })];
    else if (hostname !== "gamma-api.polymarket.com") {
      const { id, method, params } = JSON.parse(String(init?.body));
      if (method === "getAccountInfo") {
        label = `account ${names[params[0]] ?? params[0]}`;
        answer = script.accounts?.[params[0]] ?? assert.fail(`unexpected account read of ${params[0]}`);
      } else {
        assert.equal(method, "getProgramAccounts");
        const source = hostname === "api.mainnet-beta.solana.com" ? "primary" : "alternate";
        const closed = params[1].filters[0].dataSize === 35;
        const exact = params[1].filters.some((filter: { memcmp?: { offset: number } }) => filter.memcmp?.offset === 9);
        label = exact ? `${source}${closed ? " compacted" : ""} exact` : closed ? "compacted listing" : "published listing";
        index.push({ label, host: hostname, params });
        answer = exact ? script.exact?.[label as keyof NonNullable<Script["exact"]>] ?? listed()
          : script[label === "published listing" ? "published" : "compacted"] ?? listed();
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
  return { requests, index, armed, budgets: () => budgets, signal: (label: string) => signals.get(label), advance };
}

function start(link: string) {
  let state = "pending";
  const importing = importForecastPair(link);
  importing.then(() => { state = "fulfilled"; }, () => { state = "rejected"; });
  return { importing, state: () => state };
}

// A live window consults the catalog between the two indexes; a closed one searches the compacted layout instead.
const search = ["primary exact", "Polymarket", "Jupiter catalog", "alternate exact"];
const closedSearch = ["primary exact", "Polymarket", "alternate exact", "primary compacted exact", "alternate compacted exact"];
const finding = (status: number, latestOpensAt: number, message: string) => ({ status, message, retryAfter: undefined, latestOpensAt });

test("names the last published market once the requested window and the one before it have none", async t => {
  const net = network(t, { now: opensAt + 60, published: listed(fiveMinutes(stray, latest + 300), quarter(before, latest - 900), quarter(last, latest)) });
  await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:46")));
  assert.deepEqual(net.requests, [...search, "published listing"], "nothing else is read for a market of the last day");
  // The listing is the exact search without its opening time, asked of the primary index alone, and it carries
  // bytes 8–70: the layout version, the opening time and the closing time. A finalized commitment is the node's
  // default, so the client leaves it out of the body.
  assert.deepEqual(net.index.at(-1), { label: "published listing", host: "api.mainnet-beta.solana.com", params: [forecastIssuer, {
    encoding: "base64", withContext: false, dataSlice: { offset: 8, length: 62 },
    filters: [
      { dataSize: 676 },
      { memcmp: { offset: 0, bytes: "dkokXHR3DTw", encoding: "base58" } },
      { memcmp: { offset: 22, bytes: "14CUCU7nzYBAyBzfYqv5gTMy4WeBEYHzJMShRq3cez3", encoding: "base58" } },
    ],
  }] });
  // One budget each for the primary index, the catalog and the listing, and none left armed.
  assert.equal(net.budgets(), 3);
  assert.equal(net.armed.size, 0);
});

test("reads the same listing for a closed window, after its compacted searches", async t => {
  const net = network(t, { now: opensAt + 1_200, published: listed(quarter(last, latest)) });
  await assert.rejects(start(linkFor(opensAt)).importing, finding(404, latest, since("06:30", "December 5", "08:05")));
  assert.deepEqual(net.requests, [...closedSearch, "published listing"]);
});

test("accepts the market two windows before the requested one, the earliest the sentence allows", async t => {
  const net = network(t, { now: opensAt + 60, published: listed(quarter(last, opensAt - 1_800)) });
  await assert.rejects(start(linkFor(opensAt)).importing, finding(503, opensAt - 1_800, since("07:15", "December 5", "07:46")));
});

test("keeps the old sentence while only the requested window has no market", async t => {
  // A market can arrive a little after the open, and the first missing window of a pause says nothing yet.
  const net = network(t, { now: opensAt + 60, published: listed(quarter(last, opensAt - 900)) });
  await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
  assert.deepEqual(net.requests, [...search, "published listing"]);
});

test("keeps the old sentence once a market opened after the requested window", async t => {
  // The requested window was skipped while the series publishes again: "since" would be false.
  // The later market has opened, so the requested window has closed and its compacted layout is searched too.
  const net = network(t, { now: opensAt + 1_000, published: listed(quarter(last, latest), quarter(third, opensAt + 900)) });
  await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
  assert.deepEqual(net.requests, [...closedSearch, "published listing"]);
});

test("finds nothing valid among other series, other layouts and other times", async t => {
  const now = opensAt + 60;
  const net = network(t, { now, published: listed(
    fiveMinutes(stray, latest),                                    // the BTC 5-minute series on a quarter hour
    open(before, { opens: latest, closes: latest + 60 }),          // a minute market on a quarter hour
    open(last, { version: 2, opens: latest }),                     // another layout version
    open(market, { opens: latest, closes: latest + 800 }),         // not a 15-minute window
    open(other, { opens: latest + 60 }),                           // not on a quarter hour
    open(third, { opens: now + 900 }),                             // after now
    shortRow(stray, 8),                                            // a slice shorter than the layout
  ), compacted: listed(compactedRow(last, latest, 2), shortRow(stray, 4)) });
  await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
  assert.deepEqual(net.requests, [...search, "published listing", "compacted listing"]);
  // The compacted listing has no feed and no closing time to check: its version and opening time are bytes 8–17.
  assert.deepEqual(net.index.at(-1), { label: "compacted listing", host: "api.mainnet-beta.solana.com", params: [forecastIssuer, {
    encoding: "base64", withContext: false, dataSlice: { offset: 8, length: 9 },
    filters: [
      { dataSize: 35 },
      { memcmp: { offset: 0, bytes: "HaNzHQ9BgrE", encoding: "base58" } },
    ],
  }] });
});

test("keeps the old sentence when neither listing has a valid opening time", async t => {
  const net = network(t, { now: opensAt + 60 });
  await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
  assert.deepEqual(net.requests, [...search, "published listing", "compacted listing"]);
});

test("keeps the old sentence when the open listing fails", async t => {
  for (const [status, hint] of [[503], [429, "61"], [403]] as const) {
    await t.test(`HTTP ${status}${hint ? ` with Retry-After ${hint}` : ""}`, async t => {
      const net = network(t, { now: opensAt + 60, published: failure(status, hint) });
      await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
      assert.deepEqual(net.requests, [...search, "published listing"], "nothing more is read after a failed listing");
      assert.equal(net.armed.size, 0);
    });
  }
});

test("cuts a silent open listing off at its budget and keeps the old sentence", async t => {
  const net = network(t, { now: opensAt + 60, published: silent });
  const lookup = start(linkFor(opensAt));
  await net.advance(2_999);
  assert.equal(lookup.state(), "pending");
  assert.equal(net.signal("published listing")?.aborted, false);
  await net.advance(1);
  assert.equal(lookup.state(), "rejected", "the listing is cut off 3 000 ms after it began");
  assert.equal(net.signal("published listing")?.aborted, true);
  await assert.rejects(lookup.importing, { status: 503, ...noFinding });
  assert.deepEqual(net.requests, [...search, "published listing", "published listing aborted"]);
  assert.equal(net.armed.size, 0, "no timer is pending once the lookup returned");
});

test("reads nothing for a window that has not opened", async t => {
  for (const [now, sources, status] of [
    [opensAt - 60, search, 503], [opensAt - 300, search, 503],
    [opensAt - 301, ["primary exact", "Polymarket", "alternate exact"], 404],
    [opensAt - 3_600, ["primary exact", "Polymarket", "alternate exact"], 404],
  ] as const) {
    await t.test(`${opensAt - now} s before the opening`, async t => {
      const net = network(t, { now, published: listed(quarter(last, latest)) });
      await assert.rejects(start(linkFor(opensAt)).importing, { status, ...noFinding });
      assert.deepEqual(net.requests, [...sources]);
    });
  }
});

test("makes no call beyond the search for a window that has a market", async t => {
  const net = network(t, {
    now: opensAt + 60, exact: { "primary exact": indexed(market) }, published: listed(quarter(last, latest)), accounts: { [market]: account(opensAt) },
  });
  assert.deepEqual(await start(linkFor(opensAt)).importing, {
    opensAt, closesAt: opensAt + 900, jupiter: { market }, polymarket: { condition, slug: `btc-updown-15m-${opensAt}` },
  });
  await net.advance(60_000);
  assert.deepEqual(net.requests, ["primary exact", "Polymarket", "account market"]);
  assert.equal(net.index.length, 1, "only the exact search reached an index");
});

test("reads the compacted listing only without a market of the last day", async t => {
  // A stale open market is on the chain one second past the day.
  const nextDay = latest + 86_401;
  const stale = listed(quarter(stray, latest - 900));

  await t.test("a stale open market and a later compacted one", async t => {
    const net = network(t, { now: nextDay, published: stale, compacted: listed(compactedRow(last, latest + 1_800)) });
    await assert.rejects(start(linkFor(opensAt)).importing, finding(404, latest + 1_800, since("07:00", "December 5", "06:30")));
    assert.deepEqual(net.requests, [...closedSearch, "published listing", "compacted listing"]);
  });

  await t.test("no valid open market", async t => {
    const net = network(t, { now: opensAt + 60, published: listed(fiveMinutes(stray, latest)), compacted: listed(compactedRow(last, latest)) });
    await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:46")));
    assert.deepEqual(net.requests, [...search, "published listing", "compacted listing"]);
  });

  // A stale open market is no finding on its own.
  for (const [status, hint] of [[503], [429, "61"]] as const) {
    await t.test(`the compacted listing fails with HTTP ${status}`, async t => {
      const net = network(t, { now: nextDay, published: stale, compacted: failure(status, hint) });
      await assert.rejects(start(linkFor(opensAt)).importing, { status: 404, ...noFinding });
      assert.deepEqual(net.requests, [...closedSearch, "published listing", "compacted listing"]);
      assert.equal(net.armed.size, 0);
    });
  }

  await t.test("the compacted listing is cut off by its own budget", async t => {
    const net = network(t, { now: nextDay, published: stale, compacted: silent });
    const lookup = start(linkFor(opensAt));
    await net.advance(2_999);
    assert.equal(lookup.state(), "pending");
    assert.equal(net.signal("compacted listing")?.aborted, false);
    await net.advance(1);
    assert.equal(lookup.state(), "rejected", "the compacted listing is cut off 3 000 ms after it began");
    assert.equal(net.signal("compacted listing")?.aborted, true);
    await assert.rejects(lookup.importing, { status: 404, ...noFinding });
    assert.deepEqual(net.requests, [...closedSearch, "published listing", "compacted listing", "compacted listing aborted"]);
    assert.equal(net.armed.size, 0);
  });

  await t.test("a market exactly one day old", async t => {
    const net = network(t, { now: latest + 86_400, published: listed(quarter(last, latest)) });
    await assert.rejects(start(linkFor(opensAt)).importing, finding(404, latest, since("06:30", "December 5", "06:30")));
    assert.deepEqual(net.requests, [...closedSearch, "published listing"], "nothing more is read");
  });
});

test("takes the later of a stale open market and the compacted listing", async t => {
  const nextDay = latest + 86_401;

  // The compacted listing names an older market than the stale open one.
  await t.test("the stale open market is the later one", async t => {
    const net = network(t, { now: nextDay, published: listed(quarter(stray, latest - 900)), compacted: listed(compactedRow(last, latest - 1_800)) });
    await assert.rejects(start(linkFor(opensAt)).importing, finding(404, latest - 900, since("06:15", "December 5", "06:30")));
  });

  await t.test("a compacted listing with nothing valid leaves no finding", async t => {
    const net = network(t, { now: nextDay, published: listed(quarter(stray, latest - 900)) });
    await assert.rejects(start(linkFor(opensAt)).importing, { status: 404, ...noFinding });
    assert.deepEqual(net.requests, [...closedSearch, "published listing", "compacted listing"]);
  });
});

test("writes the day and the check time in UTC across a month boundary", async t => {
  const window = 1796084100;      // 00:15–00:30 UTC on 2026-12-01
  const net = network(t, { now: window + 60, published: listed(quarter(last, window - 1_800)) });
  await assert.rejects(start(linkFor(window)).importing, finding(503, 1796082300, since("23:45", "November 30", "00:16")));
});
