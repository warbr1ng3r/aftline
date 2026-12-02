import { address, isAddress } from "@solana/kit";
import { responseError } from "@/lib/http";
import { MAX_TRACKED_MARKETS } from "@/lib/market-queue";
import { readMarketQueue } from "@/lib/markets";
import { ReviewError } from "@/lib/review-error";

export async function GET(request: Request) {
  try {
    const markets = [...new Set(new URL(request.url).searchParams.getAll("market"))];
    if (!markets.length || markets.length > MAX_TRACKED_MARKETS || markets.some(market => !isAddress(market))) {
      throw new ReviewError(400, `Provide up to ${MAX_TRACKED_MARKETS} valid market addresses.`);
    }
    return Response.json(await readMarketQueue(markets.map(value => address(value))));
  } catch (error) {
    return responseError(error);
  }
}
