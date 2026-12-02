import { marketAddress } from "@/lib/markets";
import { readJsonBody, responseError } from "@/lib/http";
import { ReviewError } from "@/lib/review-error";
import { readCandidate, readWallet, reviewSettlement } from "@/lib/settlement";

export async function POST(req: Request) {
  try {
    const { market, candidate, wallet } = await readJsonBody(req);
    if (typeof market !== "string") throw new ReviewError(400, "Provide a market address.");
    return Response.json(await reviewSettlement(await marketAddress(market), readCandidate(candidate), readWallet(wallet)));
  } catch (error) {
    return responseError(error);
  }
}
