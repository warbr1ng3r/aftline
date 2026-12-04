import assert from "node:assert/strict";
import test from "node:test";
import windows from "../app/evidence/btc-windows.json";
import { forecastReference, reverseForecastReference } from "../lib/forecast-reference";

test("the published BTC journal covers the entire sample with unique transactions", () => {
  const startsAt = Date.parse("2026-12-03T08:15:00Z") / 1_000;
  assert.equal(windows.length, 48);
  assert.deepEqual(windows.map(window => window.opensAt), Array.from({ length: 48 }, (_, index) => startsAt + index * 900));
  assert.equal(windows.filter(window => window.retried).length, 14);
  const divergent = windows.filter(({ jupiter, polymarket }) => jupiter.outcome !== polymarket.outcome);
  assert.equal(divergent.length, 6);
  assert.equal(divergent.filter(({ jupiter }) => jupiter.outcome === "UP").length, 3);

  const transactions = windows.flatMap(({ jupiter, polymarket }) => [
    jupiter.openingTransaction, jupiter.settlementTransaction, polymarket.reportTransaction, polymarket.settlementTransaction,
  ]);
  assert.equal(new Set(transactions).size, 192);

  const conditions = windows.map(({ polymarket }) => polymarket.condition);
  assert.equal(new Set(conditions).size, 48);
  conditions.forEach(condition => assert.match(condition, /^0x[0-9a-f]{64}$/));
});

test("both published receipt snapshots match their own journal records", () => {
  for (const { pair, jupiter, polymarket, polygonPayout } of [forecastReference, reverseForecastReference]) {
    const row = windows.find(window => window.opensAt === pair.opensAt);
    assert(row);
    assert.equal(row.jupiter.market, pair.jupiter.market);
    assert.equal(row.jupiter.outcome, jupiter.outcome);
    assert.equal(row.polymarket.outcome, polymarket.outcome);
    assert.equal(row.polymarket.condition, pair.polymarket.condition);
    assert.equal(row.polymarket.settlementTransaction, polygonPayout);
    assert.equal(jupiter.outcome, jupiter.close >= jupiter.open ? "UP" : "DOWN");
    assert.equal(polymarket.outcome, polymarket.close >= polymarket.open ? "UP" : "DOWN");
    assert(jupiter.records.some(({ url }) => url.endsWith(`/tx/${row.jupiter.settlementTransaction}`)));
  }
});
