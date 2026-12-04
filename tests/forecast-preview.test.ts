import assert from "node:assert/strict";
import test from "node:test";
import { generateMetadata } from "../app/compare/page";
import windows from "../app/evidence/btc-windows.json" with { type: "json" };

test("comparison metadata uses only verified local window identities", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("RPC unavailable"); });
  const generic = "Compare BTC settlements · Aftline";
  const known = "https://polymarket.com/event/btc-updown-15m-1796285700";
  const foreign = windows[1];
  const foreignPins = [foreign.jupiter.openingTransaction, foreign.jupiter.settlementTransaction,
    foreign.polymarket.reportTransaction, foreign.polymarket.settlementTransaction].join(",");
  type Query = Awaited<Parameters<typeof generateMetadata>[0]["searchParams"]>;
  const cases: [Query, string][] = [
    [{ market: known }, "BTC settlements · 2026-12-03 08:15–08:30 UTC · Aftline"],
    [{ market: "https://polymarket.com/event/btc-updown-15m-1796365800" }, generic],
    [{ market: known, receipt: "invalid" }, generic],
    [{ market: known, receipt: foreignPins }, generic],
    [{ market: [known, known] }, generic],
    [{ example: ["reverse", "reverse"] }, generic],
    [{ live: "1" }, generic],
    [{ example: "reverse", jupiter: "manual" }, generic],
    [{ example: "reverse", polymarket: ["manual", "repeat"] }, generic],
  ];
  for (const [query, expected] of cases) {
    const metadata = await generateMetadata({ searchParams: Promise.resolve(query) });
    assert.equal(metadata.title, expected);
    assert.equal(metadata.openGraph?.title, expected);
  }
  assert.equal(fetch.mock.callCount(), 0);
});
