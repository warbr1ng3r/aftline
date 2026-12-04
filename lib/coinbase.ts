import { ReviewError } from "./review-error";

export type CoinbasePair = "BTC-USD" | "ETH-USD" | "SOL-USD";

export type PriceEvidence = {
  candleStart: number;
  close: string;
};

const pricePattern = /^(0|[1-9]\d{0,6})(?:\.(\d{0,7}[1-9]))?$/;
const zonedHttpDate = /^(?:[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4}|[A-Z][a-z]{5,8}, \d{2}-[A-Z][a-z]{2}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/;
const asctimeHttpDate = /^[A-Z][a-z]{2} [A-Z][a-z]{2} (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/;
const unavailable = "Coinbase candle data is temporarily unavailable.";

export function priceUnits(value: string) {
  const parsed = pricePattern.exec(value);
  if (!parsed || parsed[0] !== value) return null;
  const units = BigInt(parsed[1] + (parsed[2] ?? "").padEnd(8, "0"));
  return units > 0n ? units : null;
}

export function candleStart(endsAt: number) {
  return Math.ceil(endsAt / 60) * 60;
}

export function candleUrl(pair: CoinbasePair, start: number) {
  const url = new URL(`https://api.exchange.coinbase.com/products/${pair}/candles`);
  url.searchParams.set("granularity", "60");
  url.searchParams.set("start", new Date(start * 1_000).toISOString());
  url.searchParams.set("end", new Date((start + 60) * 1_000).toISOString());
  return url.toString();
}

function retryAfterSeconds(header: string | null) {
  const value = header?.trim() ?? "";
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  if (!zonedHttpDate.test(value) && !asctimeHttpDate.test(value)) return;
  const timestamp = Date.parse(value.endsWith(" GMT") ? value : `${value} GMT`);
  return Number.isFinite(timestamp) ? Math.max(0, Math.ceil((timestamp - Date.now()) / 1_000)) : undefined;
}

export async function fetchCandle(pair: CoinbasePair, start: number): Promise<PriceEvidence> {
  if (Date.now() / 1_000 < start + 60) {
    throw new ReviewError(409, "Waiting for the first full Coinbase candle after trading closes.");
  }
  const response = await fetch(candleUrl(pair, start), {
    cache: "no-store", signal: AbortSignal.timeout(8_000),
  }).catch(() => null);
  if (!response?.ok) {
    const retryAfter = response?.status === 429 ? retryAfterSeconds(response.headers.get("Retry-After")) : undefined;
    const hint = retryAfter !== undefined && retryAfter > 0
      ? ` Try again in ${retryAfter} ${retryAfter === 1 ? "second" : "seconds"}.` : "";
    throw new ReviewError(503, unavailable + hint, retryAfter);
  }
  const body: unknown = await response.json().catch(() => null);
  if (!Array.isArray(body)) throw new ReviewError(503, unavailable);
  // Coinbase can return candles from before the requested range.
  const candidates = body.filter(row => Array.isArray(row) && row[0] === start);
  const price: unknown = candidates[0]?.[4];
  if (candidates.length !== 1 || typeof price !== "number" || !priceUnits(String(price))) {
    throw new ReviewError(409, "Coinbase has not returned a unique valid candle for the committed minute.");
  }
  return { candleStart: start, close: String(price) };
}
