import { responseError } from "@/lib/http";
import { getReceipt } from "@/lib/settlement";

export async function GET(_req: Request, { params }: { params: Promise<{ signature: string }> }) {
  try {
    const { signature } = await params;
    const receipt = await getReceipt(signature);
    return receipt
      ? Response.json(receipt)
      : Response.json({ status: "pending" }, { status: 202 });
  } catch (error) {
    return responseError(error);
  }
}
