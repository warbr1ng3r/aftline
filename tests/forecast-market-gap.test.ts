import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { getBase58Encoder } from "@solana/kit";
import { forecastIssuer, importForecastPair, spotFeed } from "../lib/forecast-market";

// A window without a Jupiter Forecast market, once that window has opened: what the issuer published last. It is read
// from one indexed listing of the open accounts and, when that holds no market of the last day, from a walk over
// slices of the opening time of the compacted accounts, each under a budget of its own. Every number below was
// measured on 2026-12-05: the 15-minute series ended with the market that opened at 06:30 UTC, the BTC 5-minute
// series shares the layout and stores its open time in units of 10^-4 s, and a closed market is compacted about
// 24 hours after its close.

const market = "4cSdaNzQtg8Dmf1BHypZr75TN33QhyEgPUzTJMqcQQ2w";
const other = "Dh5J4WwvwoS9qDsG5Jed2stCPuffYccj3YvLqSEgVcr";
const third = "3E3psjpTPDNMynJ2bsDVbPCNEmDTnBBwk95xUyJXZVtw";
const last = "7JEvK54yYja3PR3QdM2BAJybAJF5kL8CoHtgwh2R5HhL";
const before = "AYdvtVKqVzfdxTsJrZSA37LTQZU6Tz6jLatNPQkvuANR";
const stray = "69UUvj4GBMkzTts2BDm1vfHqnxdpYqbB7wQcm6HzqDsK";
const names: Record<string, string> = { [market]: "market" };
const opensAt = 1796456700;     // the window of 07:45–08:00 UTC on 2026-12-05
const latest = 1796452200;      // the window that opened at 06:30 UTC that day
const checked = opensAt + 60;   // 07:46 UTC
const condition = `0x${"a".repeat(64)}`;
const missing = "Jupiter Forecast has no finalized BTC 15-minute market for this window yet.";
// The sentence names the day of the check as well as its time; the clock of these tests stands on 2026-12-05.
const since = (opened: string, day: string, checked: string, checkedDay = "December 5") => "Jupiter Forecast has published no BTC 15-minute " +
  `market since the window that opened at ${opened} UTC on ${day} (checked at ${checked} UTC on ${checkedDay}).`;
const linkFor = (window: number) => `https://polymarket.com/event/btc-updown-15m-${window}`;
const noFinding = { message: missing, retryAfter: undefined, latestOpensAt: undefined };
// A slice of the opening time is the value without its lower 16 bits, 65,536 seconds. The check at 07:46 UTC on
// 2026-12-05 lies in slice 27411 (0x6b13), which began on 2026-12-04 at 18:01:36 UTC and holds the 06:30 market.
const sliceOf = (time: number) => Math.floor(time / 65_536);
const first = sliceOf(checked);
const slice = (index: number) => `slice ${index}`;
const slicesRead = (start: number, count: number) => Array.from({ length: count }, (_, read) => slice(start - read));
const earlier = 1796352300;     // 02:45 UTC on 2026-12-04, the first quarter hour the walk meets in slice 27410
// The first quarter hour of a slice.
const quarterIn = (index: number) => Math.ceil(index * 65_536 / 900) * 900;
assert.equal(first, 27411);
assert.equal(sliceOf(latest), first);
assert.equal(sliceOf(earlier), first - 1);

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
// One row of a slice of the compacted accounts: bytes 8–17 of a 35-byte account, the layout version and the
// opening time.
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
  // The listing of the open accounts; it answers that nothing is listed unless scripted.
  published?: Answer;
  // The compacted accounts of one slice of the opening time, by slice; a slice answers that nothing is listed unless
  // scripted.
  slices?: Record<number, Answer>;
  accounts?: Record<string, Answer>;
};

// The lookup keeps what the issuer published last for thirty seconds per process; a test's network starts without it.
const publishedMarkets = (globalThis as typeof globalThis & {
  aftlinePublishedJupiterMarkets?: { kept?: unknown; reading?: unknown };
}).aftlinePublishedJupiterMarkets!;
const forget = () => { publishedMarkets.kept = undefined; publishedMarkets.reading = undefined; };
const reads = (net: { requests: string[] }, label: string) => net.requests.filter(request => request === label).length;
const sliceReads = (net: { requests: string[] }) => net.requests.filter(request => request.startsWith("slice ") && !request.endsWith(" aborted")).length;
// A later lookup moves the clock: `script.now` is what Date.now answers, in seconds.
const later = (script: Script, seconds: number) => { script.now += seconds; };

function network(t: TestContext, script: Script) {
  forget();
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
  // An answer that comes `ms` of the mocked clock after its request, unless the request is aborted first. Its timer
  // is the network's own, not one of the lookup's budgets.
  const after = (ms: number, response: (id: number) => Response): Answer => (_, signal) => new Promise<Response>((resolve, reject) => {
    schedule(() => resolve(response(0)), ms);
    signal?.addEventListener("abort", () => reject(signal!.reason), { once: true });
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
        const filters: { dataSize?: number; memcmp?: { offset: number; bytes: string } }[] = params[1].filters;
        const closed = filters[0].dataSize === 35;
        const compared = (offset: number) => filters.find(filter => filter.memcmp?.offset === offset)?.memcmp?.bytes;
        // The two bytes a slice read compares at offset 11 are its number, little-endian.
        const read = compared(11) === undefined ? undefined : Buffer.from(getBase58Encoder().encode(compared(11)!)).readUInt16LE(0);
        label = compared(9) ? `${source}${closed ? " compacted" : ""} exact` : closed ? slice(read!) : "published listing";
        index.push({ label, host: hostname, params });
        answer = compared(9) ? script.exact?.[label as keyof NonNullable<Script["exact"]>] ?? listed()
          : closed ? script.slices?.[read!] ?? listed() : script.published ?? listed();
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
  return { requests, index, armed, budgets: () => budgets, signal: (label: string) => signals.get(label), advance, after };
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
  const net = network(t, { now: checked, published: listed(fiveMinutes(stray, latest + 300), quarter(before, latest - 900), quarter(last, latest)) });
  await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:46")));
  assert.deepEqual(net.requests, [...search, "published listing"], "no slice is read while the open listing holds a market of the last day");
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

test("names the day of the check when a pause has lasted over midnight", async t => {
  const midnight = Date.parse("2026-12-06T00:00:00Z") / 1_000;
  const net = network(t, { now: midnight + 60, published: listed(quarter(last, latest)) });
  await assert.rejects(start(linkFor(midnight)).importing, finding(503, latest, since("06:30", "December 5", "00:01", "December 6")));
  assert.deepEqual(net.requests, [...search, "published listing"]);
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

test("keeps the old sentence while only the requested window has no compacted market", async t => {
  // The same margin for the compacted accounts: the walk finds the window before the requested one.
  const net = network(t, { now: checked, published: listed(fiveMinutes(stray, latest)), slices: { [first]: listed(compactedRow(last, opensAt - 900)) } });
  await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
  assert.deepEqual(net.requests, [...search, "published listing", slice(first)]);
});

test("finds nothing valid in the open listing among other series, other layouts and other times", async t => {
  const net = network(t, { now: checked, published: listed(
    fiveMinutes(stray, latest),                                    // the BTC 5-minute series on a quarter hour
    open(before, { opens: latest, closes: latest + 60 }),          // a minute market on a quarter hour
    open(last, { version: 2, opens: latest }),                     // another layout version
    open(market, { opens: latest, closes: latest + 800 }),         // not a 15-minute window
    open(other, { opens: latest + 60 }),                           // not on a quarter hour
    open(third, { opens: checked + 900 }),                         // after now
    shortRow(stray, 8),                                            // a slice shorter than the layout
  ) });
  await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
  assert.deepEqual(net.requests, [...search, "published listing", ...slicesRead(first, 8)], "no valid open market, then eight slices without one");
});

test("names the newest compacted market, in the slice of the check or in a later one", async t => {
  // What the chain held at 10:06 UTC on 2026-12-05: the slice of the check carries three rows of the BTC 5-minute
  // series and no quarter hour; the slice before it carries the 40 quarter hours of 2026-12-04 up to 09:45 UTC.
  await t.test("the greatest valid opening time of the first slice", async t => {
    const net = network(t, { now: checked, published: listed(fiveMinutes(stray, latest)), slices: {
      [first]: listed(compactedRow(stray, 17916105000300), compactedRow(third, 317872326000900), compactedRow(other, 317872326000300), compactedRow(before, latest - 900), compactedRow(last, latest)),
    } });
    await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:46")));
    assert.deepEqual(net.requests, [...search, "published listing", slice(first)], "the walk ends with the first slice that holds a valid row");
  });

  await t.test("the second slice, once the slice of the check holds nothing valid", async t => {
    const net = network(t, { now: checked, published: listed(fiveMinutes(stray, latest)), slices: {
      [first]: listed(compactedRow(stray, 17916105000300), compactedRow(third, 317872326000900)),
      [first - 1]: listed(compactedRow(last, earlier + 25 * 900), compactedRow(before, earlier)),
    } });
    await assert.rejects(start(linkFor(opensAt)).importing, finding(503, 1796374800, since("09:00", "December 4", "07:46")));
    assert.deepEqual(net.requests, [...search, "published listing", slice(first), slice(first - 1)]);
  });

  await t.test("the fifth slice, after four without a valid row", async t => {
    const opened = quarterIn(first - 4);
    assert.equal(opened, 1796145300);
    const net = network(t, { now: checked, published: listed(fiveMinutes(stray, latest)), slices: {
      [first - 1]: listed(shortRow(stray, 8)),
      [first - 2]: listed(compactedRow(last, opened, 2)),
      [first - 3]: listed(compactedRow(last, checked + 900)),
      [first - 4]: listed(compactedRow(last, opened)),
    } });
    await assert.rejects(start(linkFor(opensAt)).importing, finding(503, opened, since("17:15", "December 1", "07:46")));
    assert.deepEqual(net.requests, [...search, "published listing", ...slicesRead(first, 5)]);
  });
});

test("reads one slice of the opening time per request, from the slice of the check back", async t => {
  const opened = quarterIn(first - 2);
  const net = network(t, { now: checked, published: listed(fiveMinutes(stray, latest)), slices: { [first - 2]: listed(compactedRow(last, opened)) } });
  await assert.rejects(start(linkFor(opensAt)).importing, finding(503, opened, since("05:45", "December 3", "07:46")));
  // A slice read is the compacted exact search without its opening time and with two bytes at offset 11 instead,
  // and it carries bytes 8–17: the layout version and the opening time.
  const body = (bytes: string) => [forecastIssuer, {
    encoding: "base64", withContext: false, dataSlice: { offset: 8, length: 9 },
    filters: [
      { dataSize: 35 },
      { memcmp: { offset: 0, bytes: "HaNzHQ9BgrE", encoding: "base58" } },
      { memcmp: { offset: 11, bytes, encoding: "base58" } },
    ],
  }];
  assert.deepEqual(net.index.slice(-3).map(entry => [entry.label, entry.host, entry.params]), [
    [slice(27411), "api.mainnet-beta.solana.com", body("2Ui")],
    [slice(27410), "api.mainnet-beta.solana.com", body("2QJ")],
    [slice(27409), "api.mainnet-beta.solana.com", body("2Kt")],
  ]);
  // The two bytes are bits 16–31 of the opening time, little-endian. The opening time of the 06:30 market,
  // 1,796,452,200, is 0x6b13af68, so its account holds 13 6b at bytes 11–12 in either layout (the third and
  // fourth bytes of a row that starts at byte 8): the same bytes select it in the compacted form, in the slice
  // of the check, once it exists.
  const two = Buffer.from([0x13, 0x6b]);
  assert.equal(latest >> 16, 0x6b13);
  assert.deepEqual(Buffer.from(getBase58Encoder().encode("2Ui")), two);
  assert.deepEqual(Buffer.from(compactedRow(last, latest).account.data[0], "base64").subarray(3, 5), two);
  assert.deepEqual(Buffer.from(open(last, { opens: latest }).account.data[0], "base64").subarray(3, 5), two);
  // One budget each for the primary index, the catalog, the listing and the whole walk, and none left armed.
  assert.equal(net.budgets(), 4);
  assert.equal(net.armed.size, 0);
});

test("keeps the old sentence after eight slices without a valid row and reads no ninth", async t => {
  const net = network(t, { now: checked, published: listed(fiveMinutes(stray, latest)) });
  await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
  assert.deepEqual(net.requests, [...search, "published listing", ...slicesRead(first, 8)]);
  assert.equal(net.budgets(), 4);
  assert.equal(net.armed.size, 0);
});

test("keeps the old sentence when a slice read fails, and reads no further slice", async t => {
  for (const [status, hint] of [[503], [429, "61"], [403]] as const) {
    await t.test(`HTTP ${status}${hint ? ` with Retry-After ${hint}` : ""}`, async t => {
      const net = network(t, { now: checked, published: listed(fiveMinutes(stray, latest)), slices: { [first - 1]: failure(status, hint) } });
      await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
      assert.deepEqual(net.requests, [...search, "published listing", slice(first), slice(first - 1)]);
      assert.equal(net.armed.size, 0);
    });
  }
});

test("cuts the walk off at its budget, five seconds for every slice together", async t => {
  const script: Script = { now: checked, published: listed(fiveMinutes(stray, latest)) };
  const net = network(t, script);
  script.slices = { [first]: silent };

  const lookup = start(linkFor(opensAt));
  await net.advance(4_999);
  assert.equal(lookup.state(), "pending");
  assert.equal(net.signal(slice(first))?.aborted, false);
  await net.advance(1);
  assert.equal(lookup.state(), "rejected", "the walk is cut off 5 000 ms after it began");
  assert.equal(net.signal(slice(first))?.aborted, true);
  await assert.rejects(lookup.importing, { status: 503, ...noFinding });
  assert.deepEqual(net.requests, [...search, "published listing", slice(first), `${slice(first)} aborted`]);
  assert.equal(net.budgets(), 4, "one timer for the whole walk, none per slice");
  assert.equal(net.armed.size, 0, "no timer is pending once the lookup returned");
});

test("cuts a later slice read off at the end of the same budget", async t => {
  // The first slice answers after 4 500 ms without a valid row; the second is silent and has only the 500 ms left.
  const script: Script = { now: checked, published: listed(fiveMinutes(stray, latest)) };
  const net = network(t, script);
  script.slices = { [first]: net.after(4_500, id => json({ jsonrpc: "2.0", id, result: [] })), [first - 1]: silent };

  const lookup = start(linkFor(opensAt));
  await net.advance(4_499);
  assert.equal(lookup.state(), "pending");
  assert.equal(net.signal(slice(first))?.aborted, false);
  await net.advance(1);
  assert.deepEqual(net.requests.slice(-1), [slice(first - 1)], "the first slice has answered; the second is pending");
  assert.equal(lookup.state(), "pending");
  await net.advance(499);
  assert.equal(lookup.state(), "pending");
  assert.equal(net.signal(slice(first - 1))?.aborted, false);
  await net.advance(1);
  assert.equal(lookup.state(), "rejected", "the walk ends 5 000 ms after it began, not 5 000 ms after that read");
  assert.equal(net.signal(slice(first - 1))?.aborted, true);
  await assert.rejects(lookup.importing, { status: 503, ...noFinding });
  assert.deepEqual(net.requests, [...search, "published listing", slice(first), slice(first - 1), `${slice(first - 1)} aborted`]);
  assert.equal(net.budgets(), 4);
  assert.equal(net.armed.size, 0);
});

// The public index refuses a burst of identical reads, so a completed lookup is kept for thirty seconds per process.
// The first read below runs at 07:46:50; the lookups that follow move the clock through the next minute.
const readAt = opensAt + 110;

test("keeps a completed lookup for thirty seconds and names the minute of the read that produced the finding", async t => {
  const script: Script = { now: readAt, published: listed(quarter(last, latest)) };
  const net = network(t, script);
  await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:46")));
  later(script, 20);
  await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:46")));
  assert.equal(reads(net, "published listing"), 1, "a lookup twenty seconds later reads nothing and keeps the read's minute");
  later(script, 10);
  await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:47")));
  assert.equal(reads(net, "published listing"), 2, "thirty seconds after the read, the lookup reads again");
});

test("keeps a completed nothing for thirty seconds as well", async t => {
  const script: Script = { now: checked, published: listed(fiveMinutes(stray, latest)) };
  const net = network(t, script);
  await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
  assert.equal(sliceReads(net), 8);
  later(script, 29);
  await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
  assert.equal(sliceReads(net), 8, "no slice is read again within thirty seconds");
  later(script, 1);
  await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
  assert.equal(sliceReads(net), 16, "the walk runs again thirty seconds after the read");
});

test("does not keep a read that failed or was cut off, so that the next lookup reads at once", async t => {
  await t.test("the open listing refused", async t => {
    const script: Script = { now: checked, published: failure(429, "10") };
    const net = network(t, script);
    await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
    later(script, 1);
    script.published = listed(quarter(last, latest));
    await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:46")));
    assert.equal(reads(net, "published listing"), 2);
  });

  await t.test("a slice refused", async t => {
    const script: Script = { now: checked, published: listed(fiveMinutes(stray, latest)), slices: { [first]: failure(503) } };
    const net = network(t, script);
    await assert.rejects(start(linkFor(opensAt)).importing, { status: 503, ...noFinding });
    later(script, 1);
    script.slices = { [first]: listed(compactedRow(last, latest)) };
    await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:46")));
    assert.equal(reads(net, slice(first)), 2);
  });

  await t.test("the open listing cut off at its budget, the same second", async t => {
    const script: Script = { now: checked, published: silent };
    const net = network(t, script);
    const lookup = start(linkFor(opensAt));
    await net.advance(3_000);
    await assert.rejects(lookup.importing, { status: 503, ...noFinding });
    assert.equal(reads(net, "published listing"), 1);
    script.published = listed(quarter(last, latest));
    await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:46")));
    assert.equal(reads(net, "published listing"), 2);
  });
});

test("shares one running read between lookups that arrive while it runs", async t => {
  const script: Script = { now: checked };
  const net = network(t, script);
  // The listing answers 200 ms after its request.
  script.published = net.after(200, id => json({ jsonrpc: "2.0", id, result: [quarter(last, latest)] }));
  const lookups = [start(linkFor(opensAt)), start(linkFor(opensAt))];
  await net.advance(0);
  assert.equal(reads(net, "published listing"), 1, "one read of the listing reaches the index while both lookups wait");
  assert.ok(publishedMarkets.reading instanceof Promise, "the read is the lookup's shared one");
  await net.advance(200);
  await Promise.all(lookups.map(lookup => assert.rejects(lookup.importing, finding(503, latest, since("06:30", "December 5", "07:46")))));
  assert.equal(publishedMarkets.reading, undefined, "nothing is left running");
  assert.equal(reads(net, "published listing"), 1);
});

test("finds a window that has a market by its search, whatever the lookup kept", async t => {
  const script: Script = { now: checked, published: listed(quarter(last, latest)) };
  const net = network(t, script);
  await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:46")));
  // Ten seconds later the window's own market is published: the search finds it and the kept lookup is not consulted.
  later(script, 10);
  script.exact = { "primary exact": indexed(market) };
  script.accounts = { [market]: account(opensAt) };
  assert.deepEqual(await start(linkFor(opensAt)).importing, {
    opensAt, closesAt: opensAt + 900, jupiter: { market }, polymarket: { condition, slug: `btc-updown-15m-${opensAt}` },
  });
  assert.deepEqual(net.requests.slice(-3), ["primary exact", "Polymarket", "account market"]);
  assert.equal(reads(net, "published listing"), 1);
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

test("reads the slices only without a market of the last day", async t => {
  // A stale open market is on the chain one second past the day.
  const nextDay = latest + 86_401;
  const start_ = sliceOf(nextDay);
  assert.equal(start_, 27413);
  const stale = listed(quarter(stray, latest - 900));

  await t.test("a stale open market and a later compacted one", async t => {
    const net = network(t, { now: nextDay, published: stale, slices: { [first]: listed(compactedRow(last, latest + 1_800)) } });
    await assert.rejects(start(linkFor(opensAt)).importing, finding(404, latest + 1_800, since("07:00", "December 5", "06:30", "December 6")));
    assert.deepEqual(net.requests, [...closedSearch, "published listing", ...slicesRead(start_, 3)]);
  });

  await t.test("no valid open market", async t => {
    const net = network(t, { now: checked, published: listed(fiveMinutes(stray, latest)), slices: { [first]: listed(compactedRow(last, latest)) } });
    await assert.rejects(start(linkFor(opensAt)).importing, finding(503, latest, since("06:30", "December 5", "07:46")));
    assert.deepEqual(net.requests, [...search, "published listing", slice(first)]);
  });

  // A stale open market is no finding on its own.
  for (const [status, hint] of [[503], [429, "61"]] as const) {
    await t.test(`the first slice read fails with HTTP ${status}`, async t => {
      const net = network(t, { now: nextDay, published: stale, slices: { [start_]: failure(status, hint) } });
      await assert.rejects(start(linkFor(opensAt)).importing, { status: 404, ...noFinding });
      assert.deepEqual(net.requests, [...closedSearch, "published listing", slice(start_)]);
      assert.equal(net.armed.size, 0);
    });
  }

  await t.test("the walk is cut off by its budget", async t => {
    const net = network(t, { now: nextDay, published: stale, slices: { [start_]: silent } });
    const lookup = start(linkFor(opensAt));
    await net.advance(4_999);
    assert.equal(lookup.state(), "pending");
    assert.equal(net.signal(slice(start_))?.aborted, false);
    await net.advance(1);
    assert.equal(lookup.state(), "rejected", "the walk is cut off 5 000 ms after it began");
    assert.equal(net.signal(slice(start_))?.aborted, true);
    await assert.rejects(lookup.importing, { status: 404, ...noFinding });
    assert.deepEqual(net.requests, [...closedSearch, "published listing", slice(start_), `${slice(start_)} aborted`]);
    assert.equal(net.armed.size, 0);
  });

  await t.test("a market exactly one day old", async t => {
    const net = network(t, { now: latest + 86_400, published: listed(quarter(last, latest)) });
    await assert.rejects(start(linkFor(opensAt)).importing, finding(404, latest, since("06:30", "December 5", "06:30", "December 6")));
    assert.deepEqual(net.requests, [...closedSearch, "published listing"], "nothing more is read");
  });
});

test("takes the later of a stale open market and the compacted ones", async t => {
  const nextDay = latest + 86_401;
  const start_ = sliceOf(nextDay);

  // The compacted accounts name an older market than the stale open one.
  await t.test("the stale open market is the later one", async t => {
    const net = network(t, { now: nextDay, published: listed(quarter(stray, latest - 900)), slices: { [first]: listed(compactedRow(last, latest - 1_800)) } });
    await assert.rejects(start(linkFor(opensAt)).importing, finding(404, latest - 900, since("06:15", "December 5", "06:30", "December 6")));
    assert.deepEqual(net.requests, [...closedSearch, "published listing", ...slicesRead(start_, 3)]);
  });

  await t.test("eight slices with nothing valid leave no finding", async t => {
    const net = network(t, { now: nextDay, published: listed(quarter(stray, latest - 900)) });
    await assert.rejects(start(linkFor(opensAt)).importing, { status: 404, ...noFinding });
    assert.deepEqual(net.requests, [...closedSearch, "published listing", ...slicesRead(start_, 8)]);
  });
});

test("writes the day and the check time in UTC across a month boundary", async t => {
  const window = 1796084100;      // 00:15–00:30 UTC on 2026-12-01
  const net = network(t, { now: window + 60, published: listed(quarter(last, window - 1_800)) });
  await assert.rejects(start(linkFor(window)).importing, finding(503, 1796082300, since("23:45", "November 30", "00:16", "December 1")));
});
