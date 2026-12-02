import { responseError } from "@/lib/http";
import { marketAddress } from "@/lib/markets";
import { findMarketReceipt } from "@/lib/settlement";

export async function GET(_req: Request, { params }: { params: Promise<{ market: string }> }) {
  try {
    const { market } = await params;
    return Response.json({ signature: await findMarketReceipt(await marketAddress(market)) });
  } catch (error) {
    return responseError(error);
  }
}
