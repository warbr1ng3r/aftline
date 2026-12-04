import { isAddress, type Address } from "@solana/kit";
import { readJupiterMarket } from "@/lib/forecast-market";
import { replayJupiter, replayPinnedPolymarket } from "@/lib/forecast-receipt";
import { readSharedReceipt } from "@/lib/forecast-share";
import { responseError } from "@/lib/http";
import { ReviewError } from "@/lib/review-error";

const marketPrefix = "https://jup.ag/prediction/BISON-";
const headers = { "Cache-Control": "no-store" };
const inFlightReceipts = new Map<string, ReturnType<typeof verifyReceipt>>();

function decimalUsd(amount: bigint) {
  const scale = 10n ** 18n;
  const whole = (amount / scale).toString();
  const fraction = (amount % scale).toString().padStart(18, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

function venueReceipt(evidence: NonNullable<Awaited<ReturnType<typeof replayJupiter>>>) {
  return {
    outcome: evidence.outcome,
    open: decimalUsd(evidence.open),
    close: decimalUsd(evidence.close),
    proofs: evidence.records.slice(0, 2),
  };
}

async function verifyReceipt(market: Address, receipt: NonNullable<ReturnType<typeof readSharedReceipt>>) {
  const snapshot = await readJupiterMarket(market, { preferSettled: true });
  const { opensAt, closesAt } = snapshot;
  if (Date.now() < closesAt * 1_000) return null;
  const window = { opensAt, closesAt };
  let unavailable: { error: unknown; retryAfter: number } | undefined;
  function recordUnavailable(error: unknown) {
    if (error instanceof ReviewError && error.status < 500) throw error;
    const retryAfter = error instanceof ReviewError ? error.retryAfter ?? -1 : -1;
    if (!unavailable || retryAfter > unavailable.retryAfter) unavailable = { error, retryAfter };
    return null;
  }
  const [jupiter, polygon] = await Promise.all([
    replayJupiter({ ...window, jupiter: { market } }, undefined, receipt.jupiter, snapshot).catch(recordUnavailable),
    replayPinnedPolymarket(window, receipt.payout, receipt.report).catch(recordUnavailable),
  ]);
  if (!jupiter && snapshot.settledSlot === 0n && snapshot.settlementRetryAfter !== undefined) {
    recordUnavailable(new ReviewError(503, "The finalized Jupiter Forecast payout is temporarily unavailable.", snapshot.settlementRetryAfter));
  }
  if (unavailable) throw unavailable.error;
  if (!polygon) return null;
  const { polymarket: { condition, slug }, evidence: polymarket } = polygon;
  if (!jupiter || !polymarket) return null;
  return {
    window,
    jupiter: { market, ...venueReceipt(jupiter) },
    polymarket: { condition, slug, ...venueReceipt(polymarket) },
  };
}

export async function GET(req: Request) {
  try {
    const query = new URL(req.url).searchParams;
    const markets = query.getAll("market");
    const receipts = query.getAll("receipt");
    if (markets.length !== 1 || receipts.length !== 1) {
      throw new ReviewError(400, "Provide one market link and one receipt.");
    }
    const link = markets[0];
    const market = link.slice(marketPrefix.length);
    if (!link.startsWith(marketPrefix) || !isAddress(market)) {
      throw new ReviewError(400, "Provide the canonical Jupiter Forecast market link.");
    }
    const receipt = readSharedReceipt(receipts[0])!;
    const key = `${market}:${receipt.token}`;
    let active = inFlightReceipts.get(key);
    if (!active) {
      active = verifyReceipt(market, receipt).finally(() => { inFlightReceipts.delete(key); });
      inFlightReceipts.set(key, active);
    }
    const verified = await active;
    return verified ? Response.json(verified, { headers }) : Response.json({ status: "pending" }, { status: 202, headers });
  } catch (error) {
    const response = responseError(error);
    response.headers.set("Cache-Control", headers["Cache-Control"]);
    return response;
  }
}
