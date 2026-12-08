import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";
import { discoverWorldPair, parseWorldWindow, verifyWorldOpening, verifyWorldPayout, worldComparisonPath } from "../lib/world-market";
import settledWindow from "./fixtures/world-adversarial-1445.json" with { type: "json" };
import followingWindow from "./fixtures/world-adversarial-1500.json" with { type: "json" };
import liveWindow from "./fixtures/world-adversarial-listing.json" with { type: "json" };

// Recorded finalized answers of Solana mainnet on 2026-12-06, one request per record. `at1445` is the BTC window
// 14:45–15:00 UTC, which paid DOWN, `at1500` the window 15:00–15:15 UTC, which paid UP, and `at1530` the window
// 15:30–15:45 UTC, read while its five markets were still open. Every forged record below is a deep copy.
type Transaction = {
  slot: number; blockTime: number; meta: { err: unknown };
  transaction: { signatures: string[]; message: {
    accountKeys: { pubkey: string; signer: boolean }[];
    instructions: { programId: string; accounts: string[]; data: string }[];
  } };
};
type HistoryRow = { signature: string; slot: number; blockTime: number; err: unknown };
type Created = { opensAt: number; market: string; creation: Transaction };
type Mints = { context: unknown; value: ({
  owner: string; data: { parsed: { info: { mintAuthority: string; extensions: { extension: string; state: { symbol?: string } }[] } } };
} | null)[] };
type Listing = { pubkey: string; account: { data: string[]; owner: string } }[];
const at1445: Created & { settlement: Transaction; later: Transaction; history: HistoryRow[]; listing: unknown[] } = settledWindow;
const at1500: Created & { settlement: Transaction } = followingWindow;
const at1530: Created & { listing: Listing; mints: unknown; history: HistoryRow[] } = liveWindow;

const program = "prediCtPZCttYMvm2W3PtxmMxLmT1dtN7riU6Cxh6tM";
const operator = "DDucv2DeUsTsg1rfAcWAnUSUVpqfdHEzxX66ARB2JYVg";
const cash = "CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH";
const initialize = "2323bdc19b30aacb";
const determineOutcome = "1871166631956d52";
const recordPrices = "aab62bef614ee1ba";
const condition = `0x${"ab".repeat(32)}`;
const signatureOf = (tx: Transaction) => tx.transaction.signatures[0];
const first = parseWorldWindow(at1445.market, signatureOf(at1445.creation), String(at1445.opensAt));
const second = parseWorldWindow(at1500.market, signatureOf(at1500.creation), String(at1500.opensAt));
const live = parseWorldWindow(at1530.market, signatureOf(at1530.creation), String(at1530.opensAt));
const creation = first.opening;
const payout = signatureOf(at1445.settlement);
const after = signatureOf(at1445.later);
const openingSlot = BigInt(at1445.creation.slot);
const downPrices = { open: 46261723060268740000000n, close: 45939710358069470000000n, outcome: "DOWN" };

// kit names its base58 codec after its string type, so its encoder turns base58 text into bytes and its decoder turns bytes back.
const unpack = (text: string) => Buffer.from(getBase58Encoder().encode(text));
const pack = (bytes: Uint8Array) => getBase58Decoder().decode(bytes);
const call = (tx: Transaction, tag: string) => {
  const found = tx.transaction.message.instructions.find(ix => ix.programId === program && unpack(ix.data).subarray(0, 8).toString("hex") === tag);
  assert.ok(found, `no ${tag} instruction`);
  return found;
};

// A forged record is a deep copy; the recorded fixtures are never touched.
function forged(recorded: Transaction, change: (copy: Transaction) => void): Transaction {
  const copy: Transaction = structuredClone(recorded);
  change(copy);
  return copy;
}
const withData = (recorded: Transaction, tag: string, change: (data: Buffer) => void) =>
  forged(recorded, copy => { const data = unpack(call(copy, tag).data); change(data); call(copy, tag).data = pack(data); });
const withRatio = (recorded: Transaction, ratio: number) => withData(recorded, determineOutcome, data => data.writeUInt16LE(ratio, 8));
// A well-formed signature or address that no recorded transaction carries.
const fresh = (length: number, index: number) => {
  const bytes = new Uint8Array(length);
  new DataView(bytes.buffer).setUint16(length - 2, index);
  return pack(bytes) as string;
};
const swap = (items: string[], [a, b]: [number, number]) => { [items[a], items[b]] = [items[b], items[a]]; };
const replace = (data: Buffer, from: string, to: string) => { assert.notEqual(data.indexOf(from), -1); data.write(to, data.indexOf(from)); };

type Chain = { transactions: Map<string, Transaction | null>; history: Map<string, HistoryRow[]>; listing: unknown[]; mints: unknown };
type Read = { host: string; method: string; params: unknown[] };

// The recorded chain as an RPC that knows exactly these finalized records answers it.
function chain(): Chain {
  return {
    transactions: new Map([at1445.creation, at1445.settlement, at1445.later, at1500.creation, at1500.settlement, at1530.creation]
      .map(tx => [signatureOf(tx), tx] as const)),
    history: new Map([[at1445.market, at1445.history], [at1530.market, at1530.history]]),
    listing: at1530.listing, mints: at1530.mints,
  };
}

// `fromRpc` turns whatever the mocked fetch throws into a 503, so requests are recorded here and checked after the call.
function providers(t: TestContext, state: Chain) {
  const reads: Read[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "gamma-api.polymarket.com") {
      const opensAt = Number(url.pathname.slice(url.pathname.lastIndexOf("-") + 1));
      return Response.json({ slug: `btc-updown-15m-${opensAt}`, conditionId: condition,
        eventStartTime: new Date(opensAt * 1_000).toISOString(), endDate: new Date((opensAt + 900) * 1_000).toISOString(),
        resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomes: ["Up", "Down"] });
    }
    const { id, method, params } = JSON.parse(String(options?.body));
    reads.push({ host: url.hostname, method, params });
    const result = method === "getTransaction" ? state.transactions.get(params[0]) ?? null
      : method === "getSignaturesForAddress" ? state.history.get(params[0]) ?? []
      : method === "getProgramAccounts" ? state.listing
      : method === "getMultipleAccounts" ? state.mints
      : assert.fail(`unexpected Solana read ${method}`);
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  return reads;
}

// kit leaves `commitment` out of the wire request when it equals the method default, which is `finalized` for all four reads.
function assertFinalized(reads: Read[], ...methods: string[]) {
  assert.deepEqual(new Set(reads.map(read => read.method)), new Set(methods));
  for (const { method, params } of reads) {
    const asked = (params.at(-1) as { commitment?: string } | undefined)?.commitment;
    assert.ok(asked === undefined || asked === "finalized", `${method} asked for ${asked}`);
  }
}

const rejected = (status: number, message: string) => ({ status, message });
const didNotCreate = rejected(422, "This transaction did not create the specified World market.");
const wrongWindow = rejected(422, "The World market does not match this BTC window.");
const noOutcomes = rejected(422, "The World initializer does not identify the two BTC outcomes.");
const notSettlement = rejected(422, "This transaction is not the finalized settlement for this World market.");
const unavailable = (message: string) => rejected(503, message);

test("parseWorldWindow accepts one address, one signature and one ten-digit quarter hour", () => {
  const incomplete = rejected(422, "The World market link is incomplete.");
  for (const start of ["1796568301", "179656830", "17965683000", `${at1445.opensAt} `, "", 1796568300, undefined])
    assert.throws(() => parseWorldWindow(at1445.market, creation, start), incomplete, `window ${String(start)}`);
  for (const market of ["", "not an address", `${at1445.market}1`, 42, undefined])
    assert.throws(() => parseWorldWindow(market, creation, String(at1445.opensAt)), incomplete, `market ${String(market)}`);
  for (const opening of [at1445.market, `${creation}1`, "", 42, undefined])
    assert.throws(() => parseWorldWindow(at1445.market, opening, String(at1445.opensAt)), incomplete, `opening ${String(opening)}`);
  assert.deepEqual(parseWorldWindow(at1445.market, creation, String(at1445.opensAt)),
    { market: at1445.market, opening: creation, opensAt: at1445.opensAt, closesAt: at1445.opensAt + 900 });
});

test("verifyWorldOpening accepts only this market's own creation for this exact window", async t => {
  const state = chain();
  const reads = providers(t, state);
  const initializer = (tx: Transaction) => call(tx, initialize);
  const genuine = { slot: openingSlot, yesMint: initializer(at1445.creation).accounts[3], noMint: initializer(at1445.creation).accounts[4] };
  assert.deepEqual(await verifyWorldOpening(first), genuine);
  for (const shift of [-900, 900])
    await assert.rejects(verifyWorldOpening({ ...first, opensAt: first.opensAt + shift, closesAt: first.closesAt + shift }), wrongWindow, `window shifted by ${shift}`);
  await assert.rejects(verifyWorldOpening({ ...first, opening: second.opening }), didNotCreate, "the next window's market");
  const forgeries: [string, Transaction, { status: number; message: string }][] = [
    ["a failed creation", forged(at1445.creation, copy => { copy.meta.err = { InstructionError: [2, "Custom"] }; }), didNotCreate],
    ["a creation mined at the close", forged(at1445.creation, copy => { copy.blockTime = first.closesAt; }), didNotCreate],
    ["a creation mined after the close", forged(at1445.creation, copy => { copy.blockTime = first.closesAt + 3_600; }), didNotCreate],
    // jsonParsed renders the signer count of the message header as the `signer` flag of each account key.
    ["a header that no longer requires the operator", forged(at1445.creation, copy => { copy.transaction.message.accountKeys[0].signer = false; }), didNotCreate],
    ["a message without the operator key", forged(at1445.creation, copy => { copy.transaction.message.accountKeys.shift(); }), didNotCreate],
    ["another collateral mint", forged(at1445.creation, copy => { initializer(copy).accounts[1] = operator; }), didNotCreate],
    ["another token program", forged(at1445.creation, copy => { initializer(copy).accounts[7] = operator; }), didNotCreate],
    ["a second initializer for the market", forged(at1445.creation, copy => { copy.transaction.message.instructions.push(structuredClone(initializer(copy))); }), didNotCreate],
    ["a window one millisecond late", withData(at1445.creation, initialize, data => data.writeBigUInt64LE(BigInt(first.opensAt) * 1_000n + 1n, 50)), wrongWindow],
    ["a window one second short", withData(at1445.creation, initialize, data => data.writeBigUInt64LE(BigInt(first.closesAt - 1) * 1_000n, 58)), wrongWindow],
    ["an initializer cut below its labels", forged(at1445.creation, copy => { initializer(copy).data = pack(unpack(initializer(copy).data).subarray(0, 111)); }), wrongWindow],
    ["another outcome name", withData(at1445.creation, initialize, data => replace(data, "BTC Up", "ETH Up")), noOutcomes],
    ["another outcome symbol", withData(at1445.creation, initialize, data => replace(data, "BTC-UP", "ETH-UP")), noOutcomes],
    ["another outcome token", withData(at1445.creation, initialize, data => replace(data, "BTC Down", "ETH Down")), noOutcomes],
    ["a token link that names another mint", withData(at1445.creation, initialize, data => data.write("1", data.indexOf("world.xyz/") + "world.xyz/".length)), noOutcomes],
    ["swapped outcome mints", forged(at1445.creation, copy => { swap(initializer(copy).accounts, [3, 4]); }), noOutcomes],
  ];
  for (const [name, answer, error] of forgeries) {
    state.transactions.set(creation, answer);
    await assert.rejects(verifyWorldOpening(first), error, name);
  }
  // An answer for another transaction than the one requested is no evidence at all, not a rejection.
  state.transactions.set(creation, forged(at1445.creation, copy => { copy.transaction.signatures[0] = after; }));
  await assert.rejects(verifyWorldOpening(first), { status: 503 }, "an answer for another transaction");
  state.transactions.set(creation, null);
  await assert.rejects(verifyWorldOpening(first), unavailable("The finalized World market creation is temporarily unavailable."), "an unknown creation");
  assertFinalized(reads, "getTransaction");
});

test("verifyWorldPayout accepts only this market's finalized settlement and a ratio within 10,000 basis points", async t => {
  const state = chain();
  const reads = providers(t, state);
  const outcome = (tx: Transaction) => call(tx, determineOutcome);
  const down = { signature: payout, outcome: "DOWN", upBps: 0, prices: downPrices };
  assert.deepEqual(await verifyWorldPayout(first, openingSlot, payout), down);
  assert.deepEqual(await verifyWorldPayout(second, BigInt(at1500.creation.slot), signatureOf(at1500.settlement)),
    { signature: signatureOf(at1500.settlement), outcome: "UP", upBps: 10_000,
      prices: { open: 45939710358069470000000n, close: 46079471272691830000000n, outcome: "UP" } });
  for (const [name, pinned] of [["the next window's settlement", signatureOf(at1500.settlement)], ["a later transaction of the market", after],
    ["the market's own creation", creation]] as const)
    await assert.rejects(verifyWorldPayout(first, openingSlot, pinned), notSettlement, name);
  const forgeries: [string, Transaction][] = [
    ["a failed settlement attempt", forged(at1445.settlement, copy => { copy.meta.err = { InstructionError: [3, "Custom"] }; })],
    ["a settlement mined the second before the close", forged(at1445.settlement, copy => { copy.blockTime = first.closesAt - 1; })],
    ["a settlement in the opening slot", forged(at1445.settlement, copy => { copy.slot = at1445.creation.slot; })],
    // The header's signer count, as in the creation.
    ["a header that no longer requires the operator", forged(at1445.settlement, copy => { copy.transaction.message.accountKeys[0].signer = false; })],
    ["another event authority", forged(at1445.settlement, copy => { outcome(copy).accounts[2] = operator; })],
    ["an outcome call with an eleventh byte", forged(at1445.settlement, copy => { outcome(copy).data = pack(Buffer.concat([unpack(outcome(copy).data), Buffer.from([0])])); })],
    ["a second outcome call for the market", forged(at1445.settlement, copy => {
      const again = structuredClone(outcome(copy));
      again.data = pack(Buffer.from(`${determineOutcome}1027`, "hex"));
      copy.transaction.message.instructions.push(again);
    })],
  ];
  for (const [name, answer] of forgeries) {
    state.transactions.set(payout, answer);
    await assert.rejects(verifyWorldPayout(first, openingSlot, payout), notSettlement, name);
  }
  // The close second and the slot after the opening are inside the bounds of a settlement.
  state.transactions.set(payout, forged(at1445.settlement, copy => { copy.blockTime = first.closesAt; copy.slot = at1445.creation.slot + 1; }));
  assert.deepEqual(await verifyWorldPayout(first, openingSlot, payout), down);
  const invalid = rejected(422, "The World settlement has an invalid payout ratio.");
  for (const ratio of [10_001, 65_535]) {
    state.transactions.set(payout, withRatio(at1445.settlement, ratio));
    await assert.rejects(verifyWorldPayout(first, openingSlot, payout), invalid, `ratio ${ratio}`);
  }
  // A split payout is a recorded outcome of its own.
  state.transactions.set(payout, withRatio(at1445.settlement, 5_000));
  assert.deepEqual(await verifyWorldPayout(first, openingSlot, payout), { signature: payout, outcome: undefined, upBps: 5_000, prices: downPrices });
  for (const pinned of ["", first.market])
    await assert.rejects(verifyWorldPayout(first, openingSlot, pinned), rejected(422, "Enter a valid World settlement transaction signature."), JSON.stringify(pinned));
  await assert.rejects(verifyWorldPayout(first, openingSlot, fresh(64, 1)),
    unavailable("The finalized World settlement transaction is temporarily unavailable."), "an unknown settlement");
  state.transactions.set(payout, forged(at1445.settlement, copy => { copy.transaction.signatures[0] = after; }));
  await assert.rejects(verifyWorldPayout(first, openingSlot, payout), { status: 503 }, "an answer for another transaction");
  assertFinalized(reads, "getTransaction");
});

test("attributes World prices only to a supported record for the exact finalized market and window", async t => {
  const state = chain();
  providers(t, state);
  const prices = (tx: Transaction) => call(tx, recordPrices);
  const invalidRecords = [
    forged(at1445.settlement, copy => {
      const metadata = prices(copy);
      copy.transaction.message.instructions = copy.transaction.message.instructions.filter(instruction => instruction !== metadata);
    }),
    withData(at1445.settlement, recordPrices, data => { data[8] = 2; }),
    withData(at1445.settlement, recordPrices, data => { data[10] ^= 1; }),
    withData(at1445.settlement, recordPrices, data => { data.writeBigUInt64LE(BigInt(first.closesAt) * 1_000n + 1n, 50); }),
    withData(at1445.settlement, recordPrices, data => { data.writeBigInt64LE(-1n, 68); }),
    forged(at1445.settlement, copy => { prices(copy).accounts[1] = second.market; }),
    forged(at1445.settlement, copy => { prices(copy).accounts[2] = operator; }),
    forged(at1445.settlement, copy => {
      const { instructions } = copy.transaction.message;
      const index = instructions.indexOf(prices(copy));
      instructions.splice(index, 1);
      instructions.push(prices(at1445.settlement));
    }),
    forged(at1445.settlement, copy => { copy.transaction.message.instructions.unshift(structuredClone(prices(copy))); }),
  ];
  for (const tx of invalidRecords) {
    state.transactions.set(payout, tx);
    assert.deepEqual(await verifyWorldPayout(first, openingSlot, payout), { signature: payout, outcome: "DOWN", upBps: 0 });
  }
  state.transactions.set(payout, withRatio(at1445.settlement, 10_000));
  assert.deepEqual(await verifyWorldPayout(first, openingSlot, payout),
    { signature: payout, outcome: "UP", upBps: 10_000, prices: downPrices });
});

test("verifyWorldPayout searches the market history from the close and reads at most 32 post-close transactions", async t => {
  const state = chain();
  const reads = providers(t, state);
  const transactionReads = () => [...new Set(reads.filter(read => read.method === "getTransaction").map(read => read.params[0]))];
  const down = { signature: payout, outcome: "DOWN", upBps: 0, prices: downPrices };
  // Recorded: thirteen successful transactions at or after the close, the payout the oldest. Only the oldest two were
  // recorded; any other answers null, as an RPC does once it prunes a transaction.
  const postClose = at1445.history.filter(row => row.blockTime >= first.closesAt);
  const beforeClose = at1445.history.filter(row => row.blockTime < first.closesAt);
  assert.equal(postClose.length, 13);
  assert.ok(postClose.slice(0, 11).every(row => !state.transactions.has(row.signature)));
  assert.deepEqual([postClose[11]?.signature, postClose[12]?.signature], [after, payout]);
  // The search starts at the oldest and reads four at a time, so the payout is found although the newest is not it.
  assert.deepEqual(await verifyWorldPayout(first, openingSlot), down);
  assert.deepEqual(transactionReads(), [postClose[12], postClose[11], postClose[10], postClose[9]].map(row => row.signature));
  // A successful post-close transaction that was never recorded, answered with the recorded later transaction under its own signature.
  const synthetic = (from: number): HistoryRow => {
    const signature = fresh(64, from);
    state.transactions.set(signature, forged(at1445.later, copy => { copy.transaction.signatures[0] = signature; }));
    return { ...postClose[11], signature };
  };
  // A page newest first: `later` such transactions newer than the payout, the payout, `earlier` of them between the close
  // and the payout, then the recorded rows from before the close.
  const history = (earlier: number, later: number): HistoryRow[] =>
    [...Array.from({ length: later }, (_, index) => synthetic(1_000 + index)), postClose[12],
      ...Array.from({ length: earlier }, (_, index) => synthetic(2_000 + index)), ...beforeClose];
  // Exactly 32 successful transactions from the close up to the payout: the payout is the 32nd and is still read.
  state.history.set(at1445.market, history(31, 12));
  reads.length = 0;
  assert.deepEqual(await verifyWorldPayout(first, openingSlot), down);
  assert.equal(transactionReads().length, 32);
  // 32 transactions before the payout: it is the 33rd and is never read. A payout that is not among the 32 oldest
  // successful post-close transactions cannot be verified without a pinned settlement.
  const notLocated = unavailable("The World payout could not be located in the recent market history.");
  state.history.set(at1445.market, history(32, 12));
  reads.length = 0;
  await assert.rejects(verifyWorldPayout(first, openingSlot), notLocated);
  assert.equal(transactionReads().length, 32);
  assert.ok(transactionReads().every(signature => signature !== payout));
  // Transactions after the payout do not count: however busy the market, only its oldest four are read.
  state.history.set(at1445.market, history(0, 60));
  reads.length = 0;
  assert.deepEqual(await verifyWorldPayout(first, openingSlot), down);
  assert.deepEqual(transactionReads().length, 4);
  assert.equal(transactionReads()[0], payout);
  // No successful post-close transaction yet, or only a failed settlement attempt, is a payout still pending.
  for (const rows of [beforeClose, [postClose[11], { ...postClose[12], err: { InstructionError: [3, "Custom"] } }]]) {
    state.history.set(at1445.market, rows);
    assert.equal(await verifyWorldPayout(first, openingSlot), null);
  }
  // Thirty-two post-close transactions without a payout answer null while the page is short, and not located once the
  // history fills a page of 1,000 signatures, which may hide older rows.
  const page: HistoryRow[] = [...Array.from({ length: 32 }, (_, index) => synthetic(2_000 + index)),
    ...Array.from({ length: 968 }, (_, index): HistoryRow => ({ ...beforeClose[0], signature: fresh(64, 4_000 + index) }))];
  state.history.set(at1445.market, page.slice(0, 999));
  assert.equal(await verifyWorldPayout(first, openingSlot), null);
  state.history.set(at1445.market, page);
  await assert.rejects(verifyWorldPayout(first, openingSlot), notLocated);
  assertFinalized(reads, "getTransaction", "getSignaturesForAddress");
});

test("discoverWorldPair returns the single BTC market of a live window and nothing ambiguous", async t => {
  const state = chain();
  const reads = providers(t, state);
  const times = Buffer.alloc(16);
  times.writeBigUInt64LE(BigInt(live.opensAt) * 1_000n);
  times.writeBigUInt64LE(BigInt(live.closesAt) * 1_000n, 8);
  assert.deepEqual(await discoverWorldPair(live.opensAt), { window: live, polymarket: { condition, slug: `btc-updown-15m-${live.opensAt}` } });
  assert.deepEqual(reads.find(read => read.method === "getProgramAccounts")?.params, [program, { encoding: "base64",
    dataSlice: { offset: 72, length: 64 }, filters: [{ dataSize: 320 }, { memcmp: { offset: 0, bytes: pack(Buffer.from("dbbed53700e3c69a", "hex")), encoding: "base58" } },
      { memcmp: { offset: 8, bytes: operator, encoding: "base58" } }, { memcmp: { offset: 40, bytes: cash, encoding: "base58" } },
      { memcmp: { offset: 258, bytes: pack(times), encoding: "base58" } }] }]);
  // Only the up mints are read, and only the chosen market has a history and a creation to read.
  assert.deepEqual(reads.find(read => read.method === "getMultipleAccounts")?.params,
    [at1530.listing.map(entry => pack(Buffer.from(entry.account.data[0], "base64").subarray(0, 32))), { encoding: "jsonParsed" }]);
  assert.deepEqual(reads.filter(read => read.method !== "getProgramAccounts" && read.method !== "getMultipleAccounts").map(read => [read.method, read.params[0]]),
    [["getSignaturesForAddress", at1530.market], ["getTransaction", live.opening]]);
  assertFinalized(reads, "getProgramAccounts", "getMultipleAccounts", "getSignaturesForAddress", "getTransaction");

  const mints = structuredClone(at1530.mints) as Mints;
  const metadata = (mint: NonNullable<Mints["value"][number]>) => mint.data.parsed.info.extensions.find(extension => extension.extension === "tokenMetadata")!.state;
  // A second candidate whose up token claims the BTC symbol, here the recorded SOL market.
  metadata(mints.value[0]!).symbol = "BTC-UP";
  state.mints = mints;
  await assert.rejects(discoverWorldPair(live.opensAt), rejected(422, "More than one World BTC market matches this window."), "two BTC candidates");
  state.mints = at1530.mints;
  state.listing = [...at1530.listing, ...Array.from({ length: 12 }, () => at1530.listing[0]!)];
  reads.length = 0;
  await assert.rejects(discoverWorldPair(live.opensAt), rejected(422, "The World market listing is ambiguous for this window."), "seventeen accounts");
  assert.deepEqual(reads.map(read => read.method), ["getProgramAccounts"]);
  // No candidate whose up token is BTC-UP: the four recorded markets of other assets, and a window whose markets have closed.
  state.listing = at1530.listing.slice(0, 4);
  state.mints = { ...(at1530.mints as Mints), value: (at1530.mints as Mints).value.slice(0, 4) };
  reads.length = 0;
  assert.equal(await discoverWorldPair(live.opensAt), undefined);
  assert.deepEqual(reads.map(read => read.method), ["getProgramAccounts", "getMultipleAccounts"]);
  // Recorded 32 minutes after the 14:45 window closed: its markets are no longer listed. An empty listing is confirmed
  // with the second index before it counts.
  state.listing = at1445.listing;
  reads.length = 0;
  assert.equal(await discoverWorldPair(first.opensAt), undefined);
  assert.deepEqual(reads.map(read => [read.host, read.method]),
    [["api.mainnet-beta.solana.com", "getProgramAccounts"], ["api.mainnet.solana.com", "getProgramAccounts"]]);
  state.listing = at1530.listing;
  state.mints = at1530.mints;
  // Mints answered in another order than the listing cannot be tied to their market.
  state.mints = { ...(at1530.mints as Mints), value: [...(at1530.mints as Mints).value].reverse() };
  await assert.rejects(discoverWorldPair(live.opensAt), rejected(422, "The World outcome mint could not be tied to its market."), "reordered mints");
  state.mints = { ...(at1530.mints as Mints), value: (at1530.mints as Mints).value.map((mint, index) => index ? mint : null) };
  await assert.rejects(discoverWorldPair(live.opensAt), unavailable("The World outcome mints are temporarily unavailable."), "an unreadable mint");
  state.mints = at1530.mints;
  // A creation whose outcome mints are the other way round, with the token links made to agree. It passes the opening
  // verifier on its own; only the listing can contradict it.
  state.transactions.set(live.opening, forged(at1530.creation, copy => {
    const initializer = call(copy, initialize);
    const [yes, no] = [initializer.accounts[3], initializer.accounts[4]];
    swap(initializer.accounts, [3, 4]);
    const data = unpack(initializer.data);
    const [yesLink, noLink] = [data.indexOf(yes), data.indexOf(no)];
    data.write(no, yesLink);
    data.write(yes, noLink);
    initializer.data = pack(data);
  }));
  await assert.rejects(discoverWorldPair(live.opensAt), rejected(422, "The World mint pair disagrees with its creation transaction."), "swapped mints");
  assertFinalized(reads, "getProgramAccounts", "getMultipleAccounts", "getSignaturesForAddress", "getTransaction");
});

test("worldComparisonPath carries the window, the condition and the three proof records", () => {
  const link = `/compare/world?world=${first.market}&opening=${creation}&window=${first.opensAt}&condition=${condition}`;
  assert.equal(worldComparisonPath(first, condition), link);
  assert.equal(worldComparisonPath(first, condition, { settlement: payout, report: "0xreport", payout: "0xpayout" }),
    `${link}&settlement=${payout}&report=0xreport&payout=0xpayout`);
  const query = [...new URL(worldComparisonPath(first, condition, { settlement: payout, report: "0xreport", payout: "0xpayout" }), "https://aftline.example").searchParams];
  assert.deepEqual(query.map(([key]) => key), ["world", "opening", "window", "condition", "settlement", "report", "payout"]);
  assert.deepEqual(parseWorldWindow(query[0]![1], query[1]![1], query[2]![1]), first);
});
