import { getBase58Encoder, type Address, type Signature } from "@solana/kit";
import { devnetReader, explorerUrl, getDevnetRpc, MEMO_PROGRAM, PREDICT_PROGRAM } from "./devnet";
import {
  BLOCK_MEMO_PREFIX, SOURCE_MEMO_PREFIX, calculateOutcome, evidenceDigest, fetchEvidence,
  observationLabel, readEvidenceMemo, sourceUrl, type Evidence, type Outcome, type Rule,
} from "./evidence";
import { readMarket, type MarketSnapshot } from "./markets";
import {
  getResolveMarketInstructionDataDecoder, RESOLVE_MARKET_DISCRIMINATOR,
} from "./predict-generated/instructions/resolveMarket";
import { Side } from "./predict-generated/types/side";
import { ReviewError } from "./review-error";
import { sameBytes } from "./transaction";

type UnavailableCheck = { status: "unavailable"; retryAfter?: number };
type SourceCheck =
  | { status: "matches" | "differs"; outcome: Outcome; description: string; url: string; digest: string }
  | { status: "unsupported" }
  | UnavailableCheck;

type ResolutionTransaction = {
  signature: Signature;
  url: string;
  evidence: { status: "attached"; digest: string; outcome: Outcome } | { status: "absent" | "unrecognized" };
};
type TransactionCheck =
  | { status: "found"; transaction: ResolutionTransaction }
  | { status: "not-found" }
  | UnavailableCheck;

const encodeBase58 = getBase58Encoder();
const resolveDecoder = getResolveMarketInstructionDataDecoder();

function unavailableCheck(error?: unknown): UnavailableCheck {
  const retryAfter = error instanceof ReviewError ? error.retryAfter : undefined;
  return retryAfter === undefined ? { status: "unavailable" } : { status: "unavailable", retryAfter };
}

export async function auditMarket(address: Address) {
  const market = await readMarket(address);
  if (market.phase !== "resolved" || !market.winningSide) return { market, audit: null };
  const [source, transaction] = await Promise.all([
    checkSource(market, market.winningSide),
    findResolution(market, market.winningSide).catch(unavailableCheck),
  ]);
  return { market, audit: { source, transaction } };
}

async function checkSource(market: MarketSnapshot, recordedSide: Outcome): Promise<SourceCheck> {
  const rule = market.rule;
  if (!rule || market.reviewBlockedReason) return { status: "unsupported" };
  let evidence: Evidence;
  try {
    evidence = await fetchEvidence(rule);
  } catch (error) {
    return unavailableCheck(error);
  }
  const outcome = calculateOutcome(rule, evidence);
  return {
    status: outcome === recordedSide ? "matches" : "differs",
    outcome,
    description: observationLabel(rule, evidence),
    url: sourceUrl(rule, evidence),
    digest: evidenceDigest(evidence),
  };
}

async function findResolution(market: MarketSnapshot, recordedSide: Outcome): Promise<TransactionCheck> {
  const rpc = await getDevnetRpc();
  const read = devnetReader();
  const history = await read(rpc.getSignaturesForAddress(market.address, { commitment: "finalized", limit: 20 }));
  const candidates = history.filter(entry => entry.err === null).slice(0, 8);
  const memoCandidate = history.find(entry => entry.err === null && entry.memo && isEvidenceMemo(entry.memo));
  if (memoCandidate && !candidates.includes(memoCandidate)) candidates.push(memoCandidate);
  let incompleteHistory: UnavailableCheck | undefined;
  for (let offset = 0; offset < candidates.length; offset += 3) {
    const batch = candidates.slice(offset, offset + 3);
    const results = await Promise.allSettled(batch.map(entry => read(rpc.getTransaction(entry.signature, {
      commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 1,
    }))));
    for (const [index, candidate] of results.entries()) {
      const { signature, slot } = batch[index];
      const result = candidate.status === "fulfilled" ? candidate.value : null;
      if (!result?.meta || result.transaction?.signatures?.[0] !== signature || result.slot !== slot) {
        const unavailable = unavailableCheck(candidate.status === "rejected" ? candidate.reason : undefined);
        if (!incompleteHistory || (unavailable.retryAfter ?? -1) > (incompleteHistory.retryAfter ?? -1)) {
          incompleteHistory = unavailable;
        }
        continue;
      }
      if (result.meta.err !== null) continue;
      const { message } = result.transaction;
      const authority = message.accountKeys.find(key => key.pubkey === market.authority);
      if (!authority?.signer) continue;
      const resolutions = message.instructions.filter(instruction => {
        if (instruction.programId !== PREDICT_PROGRAM || !("data" in instruction) ||
            instruction.accounts.length !== 2 || instruction.accounts[0] !== market.authority ||
            instruction.accounts[1] !== market.address) return false;
        const bytes = encodeBase58.encode(instruction.data);
        return bytes.length === 9 && sameBytes(bytes.subarray(0, 8), RESOLVE_MARKET_DISCRIMINATOR) &&
          resolveDecoder.decode(bytes).winningSide === (recordedSide === "YES" ? Side.Yes : Side.No);
      });
      if (resolutions.length !== 1) continue;
      const memos = [...message.instructions, ...(result.meta.innerInstructions ?? []).flatMap(group => group.instructions)]
        .filter(instruction => instruction.programId === MEMO_PROGRAM ||
          ("program" in instruction && instruction.program === "spl-memo"));
      const snapshot = memos.flatMap(instruction => "parsed" in instruction && typeof instruction.parsed === "string" &&
        instruction.programId === MEMO_PROGRAM && isEvidenceMemo(instruction.parsed) ? [instruction.parsed] : []);
      return {
        status: "found",
        transaction: {
          signature,
          url: explorerUrl("tx", signature),
          evidence: auditMemo(snapshot, memos.length, market.rule),
        },
      };
    }
  }
  return incompleteHistory ?? { status: "not-found" };
}

function isEvidenceMemo(text: string) {
  return text.includes(BLOCK_MEMO_PREFIX) || text.includes(SOURCE_MEMO_PREFIX);
}

function auditMemo(snapshots: string[], count: number, rule: Rule | null): ResolutionTransaction["evidence"] {
  if (count === 0) return { status: "absent" };
  if (!rule || snapshots.length !== 1) return { status: "unrecognized" };
  try {
    const evidence = readEvidenceMemo(snapshots[0], rule);
    return { status: "attached", digest: evidenceDigest(evidence), outcome: calculateOutcome(rule, evidence) };
  } catch {
    return { status: "unrecognized" };
  }
}
