import { isSignature, signature } from "@solana/kit";
import { devnetRateLimit, getDevnetRpc, rpcRequest } from "@/lib/devnet";
import { readJsonBody, responseError } from "@/lib/http";
import { prepareMarketCreation, submitMarketCreation } from "@/lib/market-creation";
import { ReviewError } from "@/lib/review-error";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const raw = params.get("signature");
    const lastValidBlockHeight = params.get("lastValidBlockHeight");
    if (!raw || !isSignature(raw)) throw new ReviewError(400, "Provide a valid creation signature.");
    if (lastValidBlockHeight !== null && !/^\d{1,20}$/.test(lastValidBlockHeight)) {
      throw new ReviewError(400, "Provide a valid block height.");
    }
    const rpc = await getDevnetRpc();
    const id = signature(raw);
    const lookup = async () => (await rpc.getSignatureStatuses([id], { searchTransactionHistory: true }).send(rpcRequest())).value[0];
    let status = await lookup();
    if (!status && lastValidBlockHeight !== null) {
      const height = await rpc.getBlockHeight({ commitment: "finalized" }).send(rpcRequest());
      if (height > BigInt(lastValidBlockHeight)) {
        status = await lookup();
        if (!status) return Response.json({ status: "expired" });
      }
    }
    if (status?.err) return Response.json({ status: "failed" });
    if (status?.confirmationStatus === "finalized") return Response.json({ status: "finalized" });
    return Response.json({ status: "pending" });
  } catch (error) {
    return responseError(devnetRateLimit(error)?.error ?? error);
  }
}

export async function POST(request: Request) {
  try {
    const body = await readJsonBody(request);
    if (body.plan !== undefined) {
      if (typeof body.transaction !== "string") throw new ReviewError(400, "Provide the signed market transaction.");
      return Response.json(await submitMarketCreation(body.plan, body.transaction));
    }
    return Response.json(await prepareMarketCreation(body));
  } catch (error) {
    return responseError(error);
  }
}
