import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { parseWorldWindow, verifyWorldOpening, verifyWorldPayout, worldComparisonPath, type WorldPinnedRecords } from "../lib/world-market";
import fixture from "./fixtures/world-receipt.json" with { type: "json" };

const market = "B9Ftaa5UHp1HA2kZoZegHR3FeAxmXdTTPRRZ89mwjSiV";
const opening = fixture.opening.transaction.signatures[0];
const settlement = fixture.payout.transaction.signatures[0];
const foreign = fixture.foreign.transaction.signatures[0];
const window = parseWorldWindow(market, opening, "1796557500");
const recorded = new Map(Object.values(fixture).map(tx => [tx.transaction.signatures[0], tx]));

function transactionProviders(t: TestContext, unavailable: string[] = []) {
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, options?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    const { id, method, params } = JSON.parse(String(options?.body));
    assert.equal(method, "getTransaction");
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    reads.push(host);
    if (unavailable.includes(host)) return new Response(null, { status: 503 });
    return Response.json({ jsonrpc: "2.0", id, result: recorded.get(params[0]) ?? null });
  });
  return reads;
}

test("verifies a finalized World birth and payout for the exact BTC window", async t => {
  transactionProviders(t);
  const identity = await verifyWorldOpening(window);
  assert.equal(identity.slot, 477764963n);
  assert.deepEqual(await verifyWorldPayout(window, identity.slot, settlement), {
    signature: settlement, outcome: "DOWN", upBps: 0,
    prices: { open: 45079854840691290000000n, close: 44960304567189810000000n, outcome: "DOWN" },
  });
  await assert.rejects(verifyWorldOpening({ ...window, opensAt: window.opensAt + 900, closesAt: window.closesAt + 900 }),
    /does not match this BTC window/);
  await assert.rejects(verifyWorldPayout(window, identity.slot, foreign), /not the finalized settlement for this World market/);
});

test("reads both World records from the reserve when the primary Solana RPC fails", async t => {
  const reads = transactionProviders(t, ["api.mainnet-beta.solana.com"]);
  const identity = await verifyWorldOpening(window);
  assert.equal((await verifyWorldPayout(window, identity.slot, settlement))?.outcome, "DOWN");
  assert.deepEqual(reads, ["api.mainnet-beta.solana.com", "solana-rpc.publicnode.com", "api.mainnet-beta.solana.com", "solana-rpc.publicnode.com"]);
});

test("classifies a complete Solana outage as unavailable", async t => {
  const unavailable = ["api.mainnet-beta.solana.com", "api.mainnet.solana.com", "solana-rpc.publicnode.com"];
  const reads = transactionProviders(t, unavailable);
  await assert.rejects(verifyWorldOpening(window), { status: 503 });
  await assert.rejects(verifyWorldPayout(window, 477764963n, settlement), { status: 503 });
  assert.deepEqual(new Set(reads), new Set(unavailable));
});

test("refuses a signature with a letter outside base 58 before asking any endpoint", async t => {
  const reads = transactionProviders(t);
  const outside = (text: string) => `0${text.slice(1)}`;
  await assert.rejects(verifyWorldPayout(window, 477764963n, outside(settlement)),
    { status: 422, message: "Enter a valid World settlement transaction signature." });
  assert.throws(() => parseWorldWindow(market, outside(opening), "1796557500"),
    { status: 422, message: "The World market link is incomplete." });
  assert.throws(() => parseWorldWindow(market, `${settlement}1`, "1796557500"), { status: 422 });
  assert.deepEqual(reads, []);
});

test("treats a transaction answered without its slot as incomplete, never as a rejected payout", async t => {
  t.mock.method(globalThis, "fetch", async (input: unknown, options?: RequestInit) => {
    const { id, params } = JSON.parse(String(options?.body));
    const tx = recorded.get(params[0]);
    return Response.json({ jsonrpc: "2.0", id, result: tx ? { ...tx, slot: undefined } : null });
  });
  await assert.rejects(verifyWorldOpening(window), { status: 503 });
  await assert.rejects(verifyWorldPayout(window, 477764963n, settlement), { status: 503 });
});

test("keeps each record a card link pins on its own", () => {
  const condition = "0x01c1fe45a882c77c1588c1f13d50e8eb11000000000000000000000000000000";
  const keys = (records?: WorldPinnedRecords) =>
    [...new URL(worldComparisonPath(window, condition, records), "https://aftline.example").searchParams.keys()];
  assert.deepEqual(keys(), ["world", "opening", "window", "condition"]);
  assert.deepEqual(keys({ settlement }), ["world", "opening", "window", "condition", "settlement"]);
  assert.deepEqual(keys({ payout: "0xpayout" }), ["world", "opening", "window", "condition", "payout"]);
  assert.deepEqual(keys({ settlement, report: undefined }), ["world", "opening", "window", "condition", "settlement"]);
  assert.deepEqual(keys({ settlement, report: "0xreport", payout: "0xpayout" }),
    ["world", "opening", "window", "condition", "settlement", "report", "payout"]);
});
