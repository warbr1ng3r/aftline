import { isSignature } from "@solana/kit";
import { ReviewError } from "./review-error";

export const forecastRiskExamplePath = "/compare?amounts=example&side=DOWN#position-risk";
export const polygonTransactionExplorer = "https://polygon.blockscout.com/tx/";

export function readSharedReceipt(value: string | string[] | undefined) {
  if (value === undefined) return;
  const hashes = typeof value === "string" && value.length <= 311 ? value.split(",") : [];
  const [openingTransaction, settlementTransaction, report, payout] = hashes;
  if (hashes.length !== 4 || !isSignature(openingTransaction) || !isSignature(settlementTransaction) ||
      ![report, payout].every(hash => /^0x[0-9a-f]{64}$/i.test(hash))) {
    throw new ReviewError(400, "Shared receipt rejected. Its transaction identifiers are invalid.");
  }
  return { token: hashes.join(","), jupiter: { openingTransaction, settlementTransaction }, report, payout };
}
