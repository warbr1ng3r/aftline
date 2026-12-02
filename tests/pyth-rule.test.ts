import assert from "node:assert/strict";
import test from "node:test";
import { evaluatePythObservation } from "../lib/pyth-rule";

const rule = {
  feed: "sol-usd",
  threshold: "10000000000",
  exponent: -8,
  cutoff: 1_800_000_000,
  maxDelaySeconds: "4",
  maxConfidenceBps: "50",
};
const observation = {
  feed: rule.feed,
  price: rule.threshold,
  confidence: "50000000",
  exponent: rule.exponent,
  publishedAt: rule.cutoff,
};

test("accepts both ends of the window and treats the threshold as a strict comparison", () => {
  assert.deepEqual(evaluatePythObservation(rule, observation), { outcome: "NO" });
  assert.deepEqual(evaluatePythObservation(rule, {
    ...observation, publishedAt: rule.cutoff + 4, price: "10000000001",
  }), { outcome: "YES" });
});

test("rejects updates with the wrong timing, feed, precision, or confidence", () => {
  for (const [invalid, reason] of [
    [{ publishedAt: rule.cutoff - 1 }, /before the rule cutoff/],
    [{ publishedAt: rule.cutoff + 5 }, /after the allowed window/],
    [{ feed: "different" }, /different Pyth feed/],
    [{ exponent: -7 }, /unsupported price or precision/],
    [{ confidence: "50000001" }, /confidence interval exceeds/],
  ] as const) {
    const result = evaluatePythObservation(rule, { ...observation, ...invalid });
    assert.ok("reason" in result);
    assert.match(result.reason, reason);
  }
});
