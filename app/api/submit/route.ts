import { readJsonBody, responseError } from "@/lib/http";
import { ReviewError } from "@/lib/review-error";
import { SettlementBlockhashUnavailableError, submitSettlement } from "@/lib/settlement";

export async function POST(req: Request) {
  try {
    const { transaction } = await readJsonBody(req);
    if (typeof transaction !== "string") throw new ReviewError(400, "Provide the signed transaction.");
    return Response.json({ signature: await submitSettlement(transaction) });
  } catch (error) {
    if (error instanceof SettlementBlockhashUnavailableError) {
      return Response.json({
        error: error.message,
        code: "SETTLEMENT_BLOCKHASH_UNAVAILABLE",
        signature: error.signature,
        finalizedBlockHeight: error.finalizedBlockHeight,
      }, { status: error.status });
    }
    return responseError(error);
  }
}
