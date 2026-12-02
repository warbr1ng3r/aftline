import {
  AccountRole,
  type Address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  decompileTransactionMessage,
  getBase64Encoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type ReadonlyUint8Array,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { MEMO_PROGRAM, PREDICT_PROGRAM } from "./devnet";
import { evidenceMemo, type Evidence, type Outcome } from "./evidence";
import { getResolveMarketInstruction } from "./predict-generated/instructions/resolveMarket";
import { Side } from "./predict-generated/types/side";
import { ReviewError } from "./review-error";

export function settlementInstructions(market: Address, authority: Address, outcome: Outcome, evidence: Evidence) {
  return [
    getResolveMarketInstruction({
      market,
      signer: createNoopSigner(authority),
      winningSide: outcome === "YES" ? Side.Yes : Side.No,
    }),
    { programAddress: MEMO_PROGRAM, data: new TextEncoder().encode(evidenceMemo(evidence)) },
  ] as const;
}

export function buildSettlementTransaction(
  market: Address,
  authority: Address,
  outcome: Outcome,
  evidence: Evidence,
  lifetime: Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0],
) {
  const message = createTransactionMessage({ version: "legacy" });
  const withPayer = setTransactionMessageFeePayer(authority, message);
  const withLifetime = setTransactionMessageLifetimeUsingBlockhash(lifetime, withPayer);
  return compileTransaction(appendTransactionMessageInstructions(
    settlementInstructions(market, authority, outcome, evidence),
    withLifetime,
  ));
}

export function wireTransaction(transaction: Parameters<typeof getBase64EncodedWireTransaction>[0]) {
  return getBase64EncodedWireTransaction(transaction);
}

export function readWireTransaction(base64: string) {
  if (base64.length > 1_644 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new ReviewError(400, "Invalid Solana transaction.");
  }
  try {
    const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(base64));
    if (wireTransaction(transaction) !== base64) throw new Error();
    return transaction;
  } catch {
    throw new ReviewError(400, "Invalid Solana transaction.");
  }
}

export function sameBytes(left: ReadonlyUint8Array, right: ReadonlyUint8Array) {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

export function inspectSettlement(messageBytes: ReadonlyUint8Array) {
  const compiled = getCompiledTransactionMessageDecoder().decode(messageBytes);
  if (compiled.version !== "legacy" || compiled.instructions.length !== 2 || compiled.header.numSignerAccounts !== 1) {
    throw new ReviewError(422, "Expected one legacy PREDICT resolve and one Memo in this transaction.");
  }
  const message = decompileTransactionMessage(compiled);
  const [resolve, memo] = message.instructions;
  const [signer, market] = resolve.accounts ?? [];
  if (resolve.programAddress !== PREDICT_PROGRAM || !resolve.data || resolve.accounts?.length !== 2 ||
      signer?.role !== AccountRole.WRITABLE_SIGNER || market?.role !== AccountRole.WRITABLE ||
      signer.address !== message.feePayer.address ||
      memo.programAddress !== MEMO_PROGRAM || !memo.data || memo.accounts?.length) {
    throw new ReviewError(422, "The transaction has unexpected programs, accounts, or authority.");
  }

  const resolveData = resolve.data;
  const outcome = (["YES", "NO"] as const).find(candidate => {
    const instruction = getResolveMarketInstruction({
      market: market.address,
      signer: createNoopSigner(signer.address),
      winningSide: candidate === "YES" ? Side.Yes : Side.No,
    });
    return sameBytes(resolveData, instruction.data);
  });
  if (!outcome) throw new ReviewError(422, "This transaction does not contain a supported PREDICT resolution.");
  const memoText = new TextDecoder("utf-8", { fatal: true }).decode(memo.data);

  return { market: market.address, authority: signer.address, outcome, memo: memoText };
}
