import {
  type Address,
  type Blockhash,
  type CompiledTransactionMessage,
  type Signature,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
  assertIsFullySignedTransaction,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  isAddress,
  isSolanaError,
  signature,
  unwrapSimulationError,
  verifySignature,
} from "@solana/kit";
import { devnetRateLimit, devnetReader, explorerUrl, getDevnetRpc, PREDICT_PROGRAM, rpcRequest } from "./devnet";
import {
  BLOCK_MEMO_PREFIX,
  SOURCE_MEMO_PREFIX,
  calculateOutcome,
  evidenceDigest,
  evidenceMemo,
  fetchEvidence,
  observationLabel,
  readEvidenceMemo,
  sourceUrl,
  type Evidence,
  type Outcome,
  type Rule,
} from "./evidence";
import { readMarket, type MarketSnapshot } from "./markets";
import { ReviewError } from "./review-error";
import { PYTH_RESOLVER_PROGRAM, readPythReceipt } from "./pyth-receipt";
import { buildSettlementTransaction, inspectSettlement, readWireTransaction, sameBytes, wireTransaction } from "./transaction";

type Simulation = "passed" | "failed" | "unavailable";

type Observation = {
  sourceUrl: string;
  evidence: Evidence;
  description: string;
  digest: string;
  outcome: Outcome;
};

export type ReviewResult = {
  decision: "blocked" | "needs-authority" | "ready";
  reason: string;
  candidate: Outcome;
  observation: Observation;
  simulation: Simulation;
  transaction?: string;
  lastValidBlockHeight?: string;
};

export type Receipt = {
  kind: "block" | "price";
  signature: string;
  slot: string;
  blockTime: number | null;
  market: MarketSnapshot;
  rule: Rule;
  observation: Observation;
  sourceCheck: "matches" | "unavailable";
  sourceRetryAfter?: number;
  chainUrl: string;
};

type PythProof = Awaited<ReturnType<typeof readPythReceipt>>;
type PublicProof = Receipt | PythProof;
const claimReceiptGuidance = "This transaction is a PREDICT winnings claim. Paste the market’s Resolve Market transaction link to verify the settlement.";

export class PredictClaimReceiptError extends ReviewError {
  constructor(public readonly market: Address) {
    super(422, claimReceiptGuidance);
  }
}

export class SettlementBlockhashUnavailableError extends ReviewError {
  constructor(public readonly signature: Signature, public readonly finalizedBlockHeight: string) {
    super(409, "Solana could not validate the transaction blockhash. Check this signature before retrying.");
  }
}

// Route bundles can have distinct ReviewError classes even though they share these reads.
type ReceiptReadResult = { receipt: PublicProof | null } | {
  error: Pick<ReviewError, "status" | "message" | "retryAfter"> & { claimMarket?: Address };
};
const globalReceiptCache = globalThis as typeof globalThis & {
  settlementVerifiedProofs?: Map<Signature, { receipt: PublicProof; expiresAt: number }>;
  settlementInFlightReceiptResults?: Map<Signature, Promise<ReceiptReadResult>>;
};
const recentProofs = globalReceiptCache.settlementVerifiedProofs ??= new Map();
const inFlightReceiptReads = globalReceiptCache.settlementInFlightReceiptResults ??= new Map();

function getRecentProof(id: Signature) {
  const cached = recentProofs.get(id);
  if (!cached) return null;
  if (cached.expiresAt > Date.now()) return cached.receipt;
  recentProofs.delete(id);
  return null;
}

function cacheProof(id: Signature, receipt: PublicProof) {
  if (recentProofs.size >= 24) {
    const oldest = recentProofs.keys().next().value;
    if (oldest) recentProofs.delete(oldest);
  }
  recentProofs.set(id, { receipt, expiresAt: Date.now() + 60_000 });
}

function requireRule(market: MarketSnapshot) {
  if (market.reviewBlockedReason || !market.rule) {
    throw new ReviewError(422, market.reviewBlockedReason ?? "This market does not have a supported rule.");
  }
  return market.rule;
}

function makeObservation(rule: Rule, evidence: Evidence): Observation {
  return {
    evidence,
    description: observationLabel(rule, evidence),
    digest: evidenceDigest(evidence),
    outcome: calculateOutcome(rule, evidence),
    sourceUrl: sourceUrl(rule, evidence),
  };
}

export async function reviewSettlement(
  market: Address,
  candidate: Outcome,
  wallet: string | null,
): Promise<ReviewResult> {
  const snapshot = await readMarket(market);
  const rule = requireRule(snapshot);
  if (snapshot.phase === "resolved") throw new ReviewError(409, "This market is already settled.");
  if (snapshot.phase === "open") throw new ReviewError(409, "The market is still open.");

  const evidence = await fetchEvidence(rule);
  const observation = makeObservation(rule, evidence);
  const rpc = await getDevnetRpc();
  const read = devnetReader();
  let simulation: Simulation = "unavailable";
  let throttledSimulation: ReviewError | undefined;
  let prepared: { transaction: string; lastValidBlockHeight: string } | undefined;
  try {
    const { value: lifetime } = await read(rpc.getLatestBlockhash({ commitment: "confirmed" }));
    const wire = wireTransaction(buildSettlementTransaction(market, snapshot.authority, candidate, evidence, lifetime));
    const { value } = await read(rpc.simulateTransaction(wire as Parameters<typeof rpc.simulateTransaction>[0], {
      encoding: "base64",
      commitment: "confirmed",
      sigVerify: false,
      replaceRecentBlockhash: false,
    }));
    simulation = value.err === null ? "passed" : "failed";
    prepared = { transaction: wire, lastValidBlockHeight: lifetime.lastValidBlockHeight.toString() };
  } catch (error) {
    if (error instanceof ReviewError && error.retryAfter !== undefined) throttledSimulation = error;
  }

  const details = { candidate, observation, simulation };
  if (candidate !== observation.outcome) {
    return {
      ...details,
      decision: "blocked",
      reason: `The finalized evidence is “${observation.description}”. The rule yields ${observation.outcome}, so ${candidate} cannot be signed here.`,
    };
  }
  if (wallet !== snapshot.authority) {
    return { ...details, decision: "needs-authority", reason: "Connect this market’s authority to approve the transaction." };
  }
  if (throttledSimulation) throw throttledSimulation;
  if (simulation !== "passed" || !prepared) {
    return { ...details, decision: "blocked", reason: "The rule agrees. Signing requires a successful devnet simulation." };
  }
  return {
    ...details,
    decision: "ready",
    reason: "The rule, proposed outcome, and devnet simulation agree.",
    ...prepared,
  };
}

function checkTransactionProof(
  details: ReturnType<typeof inspectSettlement>,
  market: MarketSnapshot,
) {
  if (details.authority !== market.authority) {
    throw new ReviewError(422, "The transaction signer does not match the market authority.");
  }
  const rule = requireRule(market);
  const evidence = readEvidenceMemo(details.memo, rule);
  const observation = makeObservation(rule, evidence);
  if (details.outcome !== observation.outcome) {
    throw new ReviewError(422, "The signed outcome conflicts with the block witness or price recorded in the transaction.");
  }
  return { rule, observation };
}

async function transactionStatus(id: Signature) {
  const rpc = await getDevnetRpc();
  const { value: [status] } = await rpc.getSignatureStatuses([id], { searchTransactionHistory: true }).send(rpcRequest());
  return status === null || status?.err === null || status?.err ? status : undefined;
}

const unconfirmedSubmission = "Devnet has not confirmed submission. Check the transaction signature before trying again.";

export async function submitSettlement(base64: string) {
  const transaction = readWireTransaction(base64);
  const details = inspectSettlement(transaction.messageBytes);
  const wireSignature = transaction.signatures[details.authority];
  if (!wireSignature || !await verifySignature(
    await getPublicKeyFromAddress(details.authority), wireSignature, transaction.messageBytes,
  )) {
    throw new ReviewError(422, "This transaction requires a valid signature from the market authority.");
  }
  assertIsFullySignedTransaction(transaction);
  const id = getSignatureFromTransaction(transaction);
  const market = await readMarket(details.market);
  const { rule, observation } = checkTransactionProof(details, market);

  if (market.phase === "resolved") {
    const status = await transactionStatus(id);
    if (status?.err === null) return id;
    if (status === undefined) throw new ReviewError(503, unconfirmedSubmission);
    throw new ReviewError(409, "This market was already settled by a different transaction.");
  }
  if (market.phase === "open") throw new ReviewError(409, "The market is still open.");
  const currentEvidence = await fetchEvidence(rule, observation.evidence);
  if (evidenceMemo(currentEvidence) !== details.memo) {
    throw new ReviewError(409, rule.kind === "coinbase-price"
      ? "The price differs from the published Coinbase candle. Review and sign again."
      : "The block witness differs from the finalized chain. Review and sign again.");
  }

  const rpc = await getDevnetRpc();
  try {
    const returnedSignature = await rpc.sendTransaction(
      wireTransaction(transaction),
      { encoding: "base64", preflightCommitment: "confirmed", skipPreflight: false, maxRetries: 2n },
    ).send(rpcRequest());
    if (returnedSignature !== id) throw new Error("RPC returned a different transaction signature");
  } catch (error) {
    const readFailure = (failure: unknown) => {
      const limited = devnetRateLimit(failure);
      if (limited) throw limited.error;
      return undefined;
    };
    let existing = await transactionStatus(id).catch(readFailure);
    if (existing === null && isSolanaError(unwrapSimulationError(error), SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND)) {
      const blockhash = getSettlementBlockhash(transaction.messageBytes);
      const validity = await rpc.isBlockhashValid(blockhash, { commitment: "confirmed" }).send(rpcRequest()).catch(readFailure);
      if (validity?.value === false) {
        const height = await rpc.getBlockHeight({ commitment: "finalized" }).send(rpcRequest()).catch(readFailure);
        if (typeof height === "bigint") {
          existing = await transactionStatus(id).catch(readFailure);
          if (existing === null) throw new SettlementBlockhashUnavailableError(id, height.toString());
        }
      }
    }
    if (existing?.err) throw new ReviewError(409, "Devnet rejected the transaction. Review the market state before retrying.");
    if (!existing) {
      // The RPC can time out after broadcasting. The signed transaction ID is stable.
      throw new ReviewError(503, unconfirmedSubmission);
    }
  }
  return id;
}

function getSettlementBlockhash(bytes: Parameters<typeof inspectSettlement>[0]) {
  return getCompiledTransactionMessageDecoder().decode(bytes).lifetimeToken as Blockhash;
}

export async function getReceipt(input: string): Promise<PublicProof | null> {
  let id: Signature;
  try {
    id = signature(input);
  } catch {
    throw new ReviewError(400, "Invalid Solana transaction signature.");
  }
  const cached = getRecentProof(id);
  if (cached) return cached;

  let pending = inFlightReceiptReads.get(id);
  if (!pending) {
    pending = readFinalizedReceipt(id).then(receipt => ({ receipt }), (failure: unknown) => {
      const error = devnetRateLimit(failure)?.error ?? failure;
      if (!(error instanceof ReviewError)) throw error;
      const { status, message, retryAfter } = error;
      const claimMarket = error instanceof PredictClaimReceiptError ? error.market : undefined;
      return { error: { status, message, retryAfter, claimMarket } };
    }).finally(() => { inFlightReceiptReads.delete(id); });
    inFlightReceiptReads.set(id, pending);
  }

  const result = await pending;
  if ("receipt" in result) return result.receipt;
  const { status, message, retryAfter, claimMarket } = result.error;
  if (claimMarket) throw new PredictClaimReceiptError(claimMarket);
  throw new ReviewError(status, message, retryAfter);
}

// The pinned PM-AMM IDL defines claim_winnings with one u64 argument.
const claimWinningsDiscriminator = new Uint8Array([161, 215, 24, 59, 14, 236, 242, 221]);
const claimSetupPrograms = new Set<string>([
  "ComputeBudget111111111111111111111111111111",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
]);

function predictWinningsClaim(message: CompiledTransactionMessage): { market?: Address } | undefined {
  if (message.version !== "legacy") return;
  const { staticAccounts, instructions, header } = message;
  const claims = instructions.filter(({ programAddressIndex }) => !claimSetupPrograms.has(staticAccounts[programAddressIndex]));
  if (claims.length !== 1) return;
  const [{ programAddressIndex, accountIndices, data }] = claims;
  if (staticAccounts[programAddressIndex] !== PREDICT_PROGRAM || data?.length !== 16 ||
      !sameBytes(data.subarray(0, 8), claimWinningsDiscriminator) || accountIndices?.length !== 10 ||
      accountIndices[0] >= header.numSignerAccounts - header.numReadonlySignerAccounts ||
      staticAccounts[accountIndices[9]] !== "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") return;

  const marketIndex = accountIndices[1];
  const market = staticAccounts[marketIndex];
  if (!market || !isAddress(market) || marketIndex < header.numSignerAccounts ||
      marketIndex < staticAccounts.length - header.numReadonlyNonSignerAccounts ||
      accountIndices.lastIndexOf(marketIndex) !== 1 ||
      accountIndices.some(index => index >= staticAccounts.length) ||
      instructions.some(instruction => instruction.programAddressIndex === marketIndex)) return {};
  return { market };
}

async function readFinalizedReceipt(id: Signature): Promise<PublicProof | null> {
  const rpc = await getDevnetRpc();
  const result = await rpc.getTransaction(id, {
    commitment: "finalized",
    encoding: "base64",
    maxSupportedTransactionVersion: 1,
  }).send(rpcRequest());
  if (!result) {
    const status = await transactionStatus(id);
    if (status?.err) throw new ReviewError(422, "The transaction failed on Solana.");
    return null;
  }
  if (!result.meta || result.meta.err) throw new ReviewError(422, "The transaction failed on Solana.");
  if (result.version === 1) throw new ReviewError(422, "This transaction version does not contain a supported settlement receipt.");

  const transaction = readWireTransaction(result.transaction[0]);
  assertIsFullySignedTransaction(transaction);
  if (getSignatureFromTransaction(transaction) !== id) {
    throw new ReviewError(422, "The transaction does not match the requested signature.");
  }
  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if (compiled.version !== 1 && compiled.instructions.some(instruction =>
    compiled.staticAccounts[instruction.programAddressIndex] === PYTH_RESOLVER_PROGRAM)) {
    const receipt = await readPythReceipt(id, result, compiled);
    cacheProof(id, receipt);
    return receipt;
  }
  const claim = predictWinningsClaim(compiled);
  if (claim) {
    if (claim.market && result.meta.err === null) throw new PredictClaimReceiptError(claim.market);
    throw new ReviewError(422, claimReceiptGuidance);
  }
  const details = inspectSettlement(transaction.messageBytes);
  let market: MarketSnapshot;
  try {
    market = await readMarket(details.market, result.slot);
  } catch (error) {
    // A node can return the transaction before its finalized account snapshot catches up.
    if (isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED)) return null;
    throw error;
  }
  const { rule, observation } = checkTransactionProof(details, market);
  if (market.phase !== "resolved" || market.winningSide !== details.outcome) {
    throw new ReviewError(422, "The PREDICT account does not record this outcome.");
  }
  if (result.blockTime !== null && result.blockTime !== undefined && result.blockTime < rule.endsAt) {
    throw new ReviewError(422, "The transaction predates the observation deadline.");
  }
  if ("witnessSlot" in observation.evidence && BigInt(observation.evidence.witnessSlot) >= result.slot) {
    throw new ReviewError(422, "The block witness must precede the settlement transaction.");
  }

  let sourceRetryAfter: number | undefined;
  const currentEvidence = await fetchEvidence(rule, observation.evidence).catch((error: unknown) => {
    if (error instanceof ReviewError) sourceRetryAfter = error.retryAfter;
    return null;
  });
  if (currentEvidence && evidenceMemo(currentEvidence) !== details.memo) {
    throw new ReviewError(422, rule.kind === "coinbase-price"
      ? "The signed price conflicts with the published Coinbase candle."
      : "The signed block witness conflicts with the finalized chain.");
  }
  const sourceCheck = currentEvidence ? "matches" : "unavailable";

  const receipt: Receipt = {
    kind: rule.kind === "coinbase-price" ? "price" : "block",
    signature: id,
    slot: result.slot.toString(),
    blockTime: result.blockTime == null ? null : Number(result.blockTime),
    market,
    rule,
    observation,
    sourceCheck,
    ...(sourceRetryAfter === undefined ? {} : { sourceRetryAfter }),
    chainUrl: explorerUrl("tx", id),
  };
  if (receipt.sourceCheck === "matches") cacheProof(id, receipt);
  return receipt;
}

function receiptReadUnavailable(error: unknown) {
  if (error instanceof ReviewError) return error.status >= 500 && error.retryAfter === undefined;
  if (isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
    return error.context.statusCode >= 500 || error.context.statusCode === 408;
  }
  return (error instanceof DOMException && error.name === "TimeoutError") ||
    (error instanceof TypeError && error.message === "fetch failed");
}

export async function findMarketReceipt(address: Address): Promise<string | null> {
  for (const id of recentProofs.keys()) {
    const proof = getRecentProof(id);
    if (proof?.kind === "pyth" && proof.market.address === address) return id;
  }
  const market = await readMarket(address);
  if (market.phase !== "resolved") throw new ReviewError(409, "The market is still waiting for settlement.");

  const rpc = await getDevnetRpc();
  const read = devnetReader(10_000);
  const recent = await read(rpc.getSignaturesForAddress(address, {
    commitment: "finalized", limit: 20,
  }));

  const successful = recent.filter(entry => entry.err === null);
  const withMemo = successful.find(entry => entry.memo?.includes(BLOCK_MEMO_PREFIX) || entry.memo?.includes(SOURCE_MEMO_PREFIX));
  const candidates = withMemo ? [withMemo, ...successful.filter(entry => entry.signature !== withMemo.signature)] : successful;
  const deadline = Date.now() + 10_000;
  let incomplete = false;
  for (const candidate of candidates.slice(0, 6)) {
    if (Date.now() >= deadline) {
      incomplete = true;
      break;
    }
    try {
      const receipt = await getReceipt(candidate.signature);
      if (!receipt) incomplete = true;
      else if (receipt.market.address === address) return candidate.signature;
    } catch (error) {
      if (error instanceof ReviewError && error.status === 422) continue;
      if (!receiptReadUnavailable(error)) throw error;
      incomplete = true;
    }
  }
  if (incomplete) throw new ReviewError(503, "Some settlement transactions could not be verified. Try again shortly.");
  return null;
}

export function readCandidate(value: unknown): Outcome {
  if (value !== "YES" && value !== "NO") throw new ReviewError(400, "Choose YES or NO.");
  return value;
}

export function readWallet(value: unknown) {
  if (value == null) return null;
  if (typeof value !== "string" || !isAddress(value)) throw new ReviewError(400, "Invalid wallet address.");
  return value;
}
