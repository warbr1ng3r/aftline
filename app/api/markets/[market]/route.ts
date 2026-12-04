import { marketAddress, readMarket } from "@/lib/markets";
import { responseError } from "@/lib/http";

export async function GET(_req: Request, { params }: { params: Promise<{ market: string }> }) {
  try {
    const { market } = await params;
    return Response.json(await readMarket(await marketAddress(market), undefined, { retryRateLimit: true }));
  } catch (error) {
    return responseError(error);
  }
}
