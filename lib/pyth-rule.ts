import type { Outcome } from "./evidence";

export type PythPriceRule = {
  feed: string;
  threshold: string;
  exponent: number;
  cutoff: number;
  maxDelaySeconds: string;
  maxConfidenceBps: string;
};

export type PythObservation = {
  feed: string;
  price: string;
  confidence: string;
  exponent: number;
  publishedAt: number;
};

export function evaluatePythObservation(
  rule: PythPriceRule,
  observation: PythObservation,
): { outcome: Outcome } | { reason: string } {
  if (observation.feed !== rule.feed) {
    return { reason: "The update belongs to a different Pyth feed." };
  }
  if (observation.publishedAt < rule.cutoff) {
    return { reason: "The update was published before the rule cutoff." };
  }
  if (BigInt(observation.publishedAt) > BigInt(rule.cutoff) + BigInt(rule.maxDelaySeconds)) {
    return { reason: "The update was published after the allowed window." };
  }
  const price = BigInt(observation.price);
  const threshold = BigInt(rule.threshold);
  if (price <= 0n || threshold <= 0n || observation.exponent !== -8 || observation.exponent !== rule.exponent) {
    return { reason: "The update or threshold has an unsupported price or precision." };
  }
  if (BigInt(observation.confidence) * 10_000n > price * BigInt(rule.maxConfidenceBps)) {
    return { reason: "The price confidence interval exceeds the recorded limit." };
  }
  return { outcome: price > threshold ? "YES" : "NO" };
}
