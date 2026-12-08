import { createHash } from "node:crypto";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  getBase58Encoder, isAddress, isSignature, signature, type GetTransactionApiResponseJsonParsed, type TransactionVersion,
} from "@solana/kit";
import { rpcRequest } from "./devnet";
import {
  forecastConfig as config, forecastIssuer as issuer, fromRpc, readJupiterMarket,
  requireProof, solanaRpcs, spotFeed, type ForecastPair,
} from "./forecast-market";
import { polygonTransactionExplorer } from "./forecast-share";
import { ReviewError } from "./review-error";
import { retryMessage, serviceRetryAfter } from "./retry-after";

export const foreignExamples = {
  jupiter: "qnB7o5479UkwTkX9zT44J5QJtPoVpKHeT5vcyuWH9WfXxo12S2LU7YSBFRW3gSMgQmLiWYVwcygYxpRfKnLydZo",
  polymarket: "0xee5766e51c8d0a83d4511285bff7a9a2abd16e36ba7bbcc978769fbc63245cc1",
};

const verifier = "Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c";
const polygonReporter = "0xc12ec12e0000326890ca5560def5eb5c22b16814";
const polygonBinary = "0x1000008dd9001b968442c1000017eae6e0da00ba";
const reportTopic = "0xdc53ded0d26e27b31f5cf0e3d4c9c4bbf186d45abf6b5f88af0b1534bfbe677f";
const payoutTopic = "0xe560c1a2847d4cf2e66de11fe592605556989449f38cc3ab96e2e287daa68caa";
const polygonAsset = "4254435f5553445f545741505f36300000000000000000000000000000000000";
const polygonRpcs = ["https://polygon.drpc.org", "https://polygon-bor-rpc.publicnode.com"];
const polygonHistoricalStateReserve = "https://tenderly.rpc.polygon.community";
const polygonHistoricalStateRpcs = [polygonRpcs[0], polygonHistoricalStateReserve];
const base58 = getBase58Encoder();
const anchorTag = (name: string) => createHash("sha256").update(name).digest().subarray(0, 8);
const openInstruction = "global:update_market_with_chainlink";
const closeInstruction = "global:resolve_market_with_chainlink";
const oracleOpenTag = anchorTag(openInstruction);
const oracleCloseTag = anchorTag(closeInstruction);
const verifierTag = anchorTag("global:verify");

function marketOutcome(open: bigint, close: bigint) {
  return close >= open ? "UP" as const : "DOWN" as const;
}

function readableSolanaInstructions(instructions: unknown) {
  return Array.isArray(instructions) && instructions.every(ix => {
    if (typeof ix?.programId !== "string") return false;
    if (ix.programId !== issuer) return true;
    if ("data" in ix || "accounts" in ix) {
      return typeof ix.data === "string" && !/[^1-9A-HJ-NP-Za-km-z]/.test(ix.data) &&
        Array.isArray(ix.accounts) && ix.accounts.every((account: unknown) => typeof account === "string" && isAddress(account));
    }
    return typeof ix.program === "string" && ix.parsed != null;
  });
}

// The comparison page and receipt API can load separate bundles in the same process.
type SolanaTransactionRead = Promise<GetTransactionApiResponseJsonParsed<void | TransactionVersion> | null>;
const globalSolanaReads = globalThis as typeof globalThis & {
  aftlineInFlightSolanaTransactionReads?: Map<string, SolanaTransactionRead>;
};
const inFlightSolanaTransactionReads = globalSolanaReads.aftlineInFlightSolanaTransactionReads ??=
  new Map<string, SolanaTransactionRead>();

async function solanaTransaction(id: string, market: string, { expectedSlot, preferredRpc }: {
  expectedSlot?: bigint; preferredRpc?: typeof solanaRpcs[number];
} = {}) {
  requireProof(isSignature(id), "Enter a valid Solana transaction signature.");
  const rpcs = preferredRpc && preferredRpc !== solanaRpcs[0]
    ? [preferredRpc, ...solanaRpcs.filter(rpc => rpc !== preferredRpc)] : solanaRpcs;
  return fromRpc(rpcs, async rpc => {
    const key = `${solanaRpcs.indexOf(rpc)}:${id}`;
    let read = inFlightSolanaTransactionReads.get(key);
    if (!read) {
      read = rpc.getTransaction(signature(id), {
        commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0,
      }).send(rpcRequest()).finally(() => { inFlightSolanaTransactionReads.delete(key); });
      inFlightSolanaTransactionReads.set(key, read);
    }
    // Each caller checks its slot against the shared provider response.
    const value = await read;
    if (!value || typeof value.slot !== "bigint" || (expectedSlot !== undefined && value.slot !== expectedSlot)) {
      throw new ReviewError(503, "The transaction is not available at the expected finalized slot.");
    }
    const { meta, transaction, blockTime } = value;
    const actualSignature = Array.isArray(transaction?.signatures) ? transaction.signatures[0] : undefined;
    const hasSignature = typeof actualSignature === "string" && isSignature(actualSignature);
    requireProof(meta?.err == null && (!hasSignature || actualSignature === id),
      "The Solana transaction did not finalize successfully.");
    if (actualSignature !== id || !meta || meta.err !== null || typeof blockTime !== "bigint" ||
        !readableSolanaInstructions(transaction?.message?.instructions) ||
        !Array.isArray(meta.innerInstructions) || meta.innerInstructions.some(group =>
          typeof group?.index !== "number" || !readableSolanaInstructions(group.instructions)) ||
        !Array.isArray(meta.logMessages) || meta.logMessages.some(line => typeof line !== "string")) {
      throw new ReviewError(503, "The finalized Solana transaction data is incomplete.");
    }
    const tx = { ...value, meta, rpc };
    if (incompleteOracleInput(tx, market)) {
      throw new ReviewError(503, "The finalized Chainlink verifier input is incomplete.");
    }
    return tx;
  }, "Solana");
}

type SolanaTransaction = Awaited<ReturnType<typeof solanaTransaction>>;

function oracleInvocation(tx: SolanaTransaction) {
  const calls = tx.transaction.message.instructions;
  const issuerCalls = calls.filter(ix => "data" in ix).filter(ix => ix.programId === issuer);
  const call = issuerCalls[0];
  if (issuerCalls.length !== 1) return {};
  const nested = (tx.meta.innerInstructions ?? []).flatMap(group => group.instructions
    .filter(ix => ix.programId === verifier)
    .map(ix => ({ index: group.index, ix })));
  return { call, verification: nested.length === 1 && nested[0].index === calls.indexOf(call) ? nested[0].ix : undefined };
}

function oracleInput(data: unknown) {
  return typeof data === "string" && /^[1-9A-HJ-NP-Za-km-z]+$/.test(data) ? Buffer.from(base58.encode(data)) : undefined;
}

function missingVectorBytes(input: Buffer) {
  return input.length < 12 || input.readUInt32LE(8) > input.length - 12;
}

function incompleteOracleInput(tx: SolanaTransaction, market: string) {
  const { call, verification } = oracleInvocation(tx);
  if (call?.accounts[1] !== market || call.accounts[2] !== config || call.accounts[3] !== verifier || !verification) return false;
  const input = oracleInput(call.data);
  const tag = input?.subarray(0, 8);
  if (!input || !(tag?.equals(oracleOpenTag) || tag?.equals(oracleCloseTag))) return false;
  const verified = oracleInput("data" in verification ? verification.data : undefined);
  return missingVectorBytes(input) || !verified || verified.length < 8 ||
    (verified.subarray(0, 8).equals(verifierTag) && missingVectorBytes(verified));
}

function oraclePrice(tx: SolanaTransaction, market: string, boundary: number, instruction: string) {
  const { call, verification } = oracleInvocation(tx);
  const input = oracleInput(call?.data);
  requireProof(call && input?.subarray(0, 8).equals(anchorTag(instruction)),
    "The transaction does not contain the expected Jupiter Forecast instruction.");
  requireProof(call.accounts[1] === market,
    "This transaction belongs to a different Jupiter Forecast market.");
  const logs = tx.meta.logMessages ?? [];
  const prefix = `Program return: ${verifier} `;
  const reports = logs.filter(line => line.startsWith(prefix));
  requireProof(call.accounts[2] === config && call.accounts[3] === verifier && verification &&
    reports.length === 1 && logs.includes(`Program ${verifier} success`),
  "A unique successful Chainlink verification was not found inside the market instruction.");
  const verified = oracleInput("data" in verification ? verification.data : undefined);
  requireProof(input && verified && input.length > 12 && verified.subarray(0, 8).equals(verifierTag) &&
    input.readUInt32LE(8) === input.length - 12 && input.subarray(8).equals(verified.subarray(8)),
    "The Chainlink verifier did not receive the Jupiter Forecast instruction's report.");
  const report = Buffer.from(reports[0].slice(prefix.length), "base64");
  requireProof(report.length === 288 && report.subarray(0, 32).toString("hex") === spotFeed &&
    tx.blockTime != null, "The Chainlink report does not contain the expected BTC/USD feed.");
  const [validFrom, observedAt] = [32, 64].map(offset =>
    BigInt(`0x${report.subarray(offset, offset + 32).toString("hex")}`));
  requireProof(validFrom <= BigInt(boundary) && BigInt(boundary) <= observedAt && observedAt <= tx.blockTime,
    "The Chainlink report does not cover this market’s observation boundary.");
  const price = BigInt.asIntN(256, BigInt(`0x${report.subarray(192, 224).toString("hex")}`));
  requireProof(price > 0n && price < (1n << 191n), "The verified report contains an invalid BTC price.");
  return price;
}

const marketResolvedEvent = Buffer.concat([Buffer.from("e445a52e51cb9a1d", "hex"), anchorTag("event:MarketResolved")]);
const issuerEventAuthority = "DSv6nw6XZoW9TAqeSrXNMJJecBxocEWVFpg9Rq7RM2pG";

type JupiterPair = Pick<ForecastPair, "opensAt" | "closesAt" | "jupiter">;
type JupiterSnapshot = Awaited<ReturnType<typeof readJupiterMarket>>;
type ClosedJupiterSnapshot = Extract<JupiterSnapshot, { compactedSlot: bigint }>;
type SolanaHistory = Awaited<ReturnType<typeof jupiterHistory>>;
type JupiterHistoryRead = Promise<SolanaTransaction | ReviewError | undefined>;

function verifyClosedJupiterPayout(tx: SolanaTransaction, pair: JupiterPair,
  compactedSlot: bigint, compactedAt: bigint, upBps: number) {
  const resolutionIndex = tx.transaction.message.instructions.findIndex(ix => ix.programId === issuer && "data" in ix);
  // The issuer's Anchor self-CPI records the payout before CloseMarket2 compacts the account.
  const events = (tx.meta.innerInstructions ?? [])
    .filter(group => group.index === resolutionIndex)
    .flatMap(group => group.instructions.flatMap(ix => {
      if (ix.programId !== issuer || !("data" in ix) || ix.stackHeight !== 2 ||
          ix.accounts.length !== 1 || ix.accounts[0] !== issuerEventAuthority) return [];
      const data = Buffer.from(base58.encode(ix.data));
      return data.subarray(0, 16).equals(marketResolvedEvent) ? [data] : [];
    }));
  const [event] = events;
  const mismatch = "The original Jupiter Forecast payout could not be verified for this closed market.";
  requireProof(events.length === 1 && event.length === 139 && event[16] === 1, mismatch);
  const resolvedAt = event.readBigUInt64LE(67);
  requireProof(event.subarray(17, 49).equals(Buffer.from(base58.encode(pair.jupiter.market))) &&
    event.readBigUInt64LE(49) === BigInt(pair.opensAt) && event.readUInt16LE(57) === upBps &&
    event.readBigUInt64LE(59) === tx.slot && tx.slot < compactedSlot &&
    resolvedAt >= BigInt(pair.closesAt) && resolvedAt <= compactedAt &&
    typeof tx.blockTime === "bigint" && tx.blockTime <= compactedAt, mismatch);
}

async function jupiterHistory(rpc: typeof solanaRpcs[number], market: ForecastPair["jupiter"]["market"],
  closeSlot: bigint, before?: string) {
  return rpc.getSignaturesForAddress(market, {
    commitment: "finalized", minContextSlot: closeSlot, limit: 100, before: before ? signature(before) : undefined,
  }).send(rpcRequest());
}

async function jupiterHistoryThroughOpening(rpc: typeof solanaRpcs[number], market: JupiterPair["jupiter"]["market"],
  minimumSlot: bigint, opensAt: bigint) {
  const history: SolanaHistory[number][] = [];
  let before: string | undefined;
  for (let page = 0; page < 3; page += 1) {
    const rows = await jupiterHistory(rpc, market, minimumSlot, before);
    history.push(...rows);
    const oldest = rows.at(-1);
    if (!oldest || rows.length < 100 || (oldest.blockTime != null && oldest.blockTime < opensAt)) break;
    before = oldest.signature;
  }
  return history;
}

function hasJupiterInstruction(tx: SolanaTransaction, market: string, tag: Uint8Array) {
  return tx.transaction.message.instructions.some(ix => ix.programId === issuer && "data" in ix &&
    ix.accounts[1] === market && Buffer.from(base58.encode(ix.data)).subarray(0, 8).equals(tag));
}

async function findJupiterTransactions(pair: JupiterPair, closeSlot: bigint, preferReserve: boolean) {
  const market = pair.jupiter.market;
  const opensAt = BigInt(pair.opensAt);
  const closesAt = BigInt(pair.closesAt);
  const finalized = new Map<string, SolanaTransaction>();
  const throttled = new Map<string, ReviewError>();

  function isOpeningTime(time: bigint | null | undefined) {
    return time != null && time >= opensAt && time <= closesAt;
  }

  async function find(rpc: typeof solanaRpcs[number], rows: SolanaHistory[number][], instruction: string,
    reads: Map<string, JupiterHistoryRead>) {
    const tag = anchorTag(instruction);
    let retryAfter: number | undefined;
    for (const row of rows.slice(0, 8)) {
      const key = `${row.signature}:${row.slot}`;
      const cached = finalized.get(key) ?? throttled.get(key);
      let read = reads.get(key);
      if (!cached && !read) {
        read = solanaTransaction(row.signature, market, { expectedSlot: row.slot, preferredRpc: rpc }).then(tx => {
          finalized.set(key, tx);
          return tx;
        }, (error: unknown) => {
          if (!(error instanceof ReviewError) || error.status !== 503) throw error;
          if (error.retryAfter === undefined) return undefined;
          throttled.set(key, error);
          return error;
        });
        reads.set(key, read);
      }
      const tx = cached ?? await read;
      if (tx instanceof ReviewError) {
        retryAfter = Math.max(retryAfter ?? 0, tx.retryAfter ?? 0);
        continue;
      }
      if (!tx || (instruction === openInstruction && !isOpeningTime(tx.blockTime))) continue;
      if (hasJupiterInstruction(tx, market, tag)) return { tx };
    }
    return { retryAfter };
  }

  const providers = preferReserve ? [solanaRpcs[1], solanaRpcs[0]] : solanaRpcs;
  return fromRpc(providers, async rpc => {
    const history = await jupiterHistoryThroughOpening(rpc, market, closeSlot, opensAt);
    const recent = history.filter(row => row.err === null);
    const beforeClose = recent.filter(row => row.slot < closeSlot).reverse();
    const opening = [
      ...beforeClose.filter(row => isOpeningTime(row.blockTime)),
      ...beforeClose.filter(row => row.blockTime == null),
    ];
    // Both scans share unavailable reads only for this provider's history.
    const reads = new Map<string, JupiterHistoryRead>();
    const [openingResult, closingResult] = await Promise.all([
      find(rpc, opening, openInstruction, reads),
      find(rpc, recent.filter(row => row.slot === closeSlot), closeInstruction, reads),
    ]);
    if (!openingResult.tx || !closingResult.tx) {
      const hints = [openingResult.retryAfter, closingResult.retryAfter].filter(hint => hint !== undefined);
      const retryAfter = hints.length ? Math.max(...hints) : undefined;
      throw new ReviewError(503, "The expected Jupiter price transaction has not been found in finalized market history.", retryAfter);
    }
    return [openingResult.tx, closingResult.tx] as const;
  }, "Solana");
}

async function replayClosedJupiterHistory(pair: JupiterPair, snapshot: ClosedJupiterSnapshot) {
  const market = pair.jupiter.market;
  const { compactedSlot } = snapshot;
  const opensAt = BigInt(pair.opensAt);
  const openTag = anchorTag(openInstruction);
  const closeTag = anchorTag(closeInstruction);
  const unavailable = (retryAfter?: number) =>
    new ReviewError(503, "The original Jupiter Forecast transactions are unavailable for this closed market.", retryAfter);
  const finalized = new Map<string, SolanaTransaction>();
  const throttled = new Map<string, ReviewError>();

  return fromRpc(solanaRpcs, async rpc => {
    const history = await jupiterHistoryThroughOpening(rpc, market, compactedSlot, opensAt);
    const older = history.find(row => row.slot < compactedSlot && row.blockTime != null && row.blockTime < opensAt);
    if (!older || !history.some(row => row.slot === compactedSlot && row.err === null) ||
        new Set(history.map(row => row.signature)).size !== history.length ||
        history.some((row, index) => !isSignature(row.signature) || typeof row.slot !== "bigint" ||
          row.confirmationStatus !== "finalized" || row.err === undefined || (index > 0 && row.slot > history[index - 1].slot))) {
      throw unavailable();
    }
    // A clipped or unreadable candidate set cannot demonstrate a unique resolution.
    const candidates = history.filter(row => row.slot > older.slot && row.slot < compactedSlot && row.err === null);
    if (candidates.length > 8) throw unavailable();

    try {
      const attempts = await Promise.all(candidates.map(async row => {
        const key = `${row.signature}:${row.slot}`;
        const earlier = finalized.get(key) ?? throttled.get(key);
        if (earlier) return earlier;
        try {
          const transaction = await solanaTransaction(row.signature, market, { expectedSlot: row.slot, preferredRpc: rpc });
          finalized.set(key, transaction);
          return transaction;
        } catch (error) {
          if (!(error instanceof ReviewError) || error.status !== 503) throw error;
          if (error.retryAfter !== undefined) throttled.set(key, error);
          return error;
        }
      }));
      const transactions = attempts.filter((attempt): attempt is SolanaTransaction => !(attempt instanceof ReviewError));
      if (transactions.length !== attempts.length) {
        const hints = attempts.flatMap(attempt => attempt instanceof ReviewError && attempt.retryAfter !== undefined ? [attempt.retryAfter] : []);
        throw unavailable(hints.length ? Math.max(...hints) : undefined);
      }
      const openings = transactions.filter(tx => hasJupiterInstruction(tx, market, openTag));
      const closings = transactions.filter(tx => hasJupiterInstruction(tx, market, closeTag));
      const [opening] = openings;
      if (openings.length !== 1 || closings.length !== 1 || opening.blockTime == null ||
          opening.blockTime < opensAt || opening.blockTime > BigInt(pair.closesAt)) throw unavailable();
      return verifyJupiterReceipt(pair, snapshot, opening, closings[0]);
    } catch (error) {
      if (error instanceof ReviewError && error.status < 500) throw unavailable();
      throw error;
    }
  }, "Solana");
}

export function checkJupiterSettlement(snapshot: JupiterSnapshot) {
  if (snapshot.settledSlot !== 0n) return true;
  if (snapshot.settlementRetryAfter !== undefined && Date.now() >= snapshot.closesAt * 1_000) {
    throw new ReviewError(503, "The finalized Jupiter Forecast payout is temporarily unavailable.", snapshot.settlementRetryAfter);
  }
  return false;
}

export async function replayJupiter(pair: JupiterPair, settlement?: string, journal?: {
  openingTransaction: string;
  settlementTransaction: string;
}, snapshot?: JupiterSnapshot) {
  const { jupiter, closesAt } = pair;
  const knownSettlement = settlement ?? journal?.settlementTransaction;
  const supplied = knownSettlement === undefined ? undefined : await solanaTransaction(knownSettlement, jupiter.market);
  if (supplied) oraclePrice(supplied, jupiter.market, closesAt, closeInstruction);
  const settledSnapshot = supplied && snapshot?.market === jupiter.market && snapshot.settledSlot !== 0n &&
    typeof snapshot.contextSlot === "bigint" && snapshot.contextSlot >= supplied.slot;
  let preferReserveHistory = false;
  const marketRead = settledSnapshot ? snapshot : readJupiterMarket(jupiter.market, {
    minContextSlot: supplied?.slot,
    preferSettled: true,
    onSettledFromReserve: knownSettlement === undefined ? () => { preferReserveHistory = true; } : undefined,
  });
  const pinnedOpening = settlement === undefined && journal && supplied
    ? solanaTransaction(journal.openingTransaction, jupiter.market, { preferredRpc: supplied.rpc }) : undefined;
  // The account check still takes precedence if the opening read fails first.
  void pinnedOpening?.catch(() => undefined);
  let market: JupiterSnapshot;
  try {
    market = await marketRead;
    if (!checkJupiterSettlement(market)) return null;
  } catch (error) {
    if (!(error instanceof ReviewError) || error.status !== 503 || !pinnedOpening) throw error;
    const openingRetryAfter = await pinnedOpening.then(() => undefined, (failure: unknown) =>
      failure instanceof ReviewError && failure.status === 503 ? failure.retryAfter : undefined);
    if (openingRetryAfter !== undefined && openingRetryAfter > (error.retryAfter ?? -1)) {
      throw new ReviewError(error.status, retryMessage(error.message, openingRetryAfter), openingRetryAfter);
    }
    throw error;
  }
  if ("compactedSlot" in market && supplied === undefined && journal === undefined) {
    return replayClosedJupiterHistory(pair, market);
  }
  const transactions = journal && supplied
    ? [await (pinnedOpening ?? solanaTransaction(journal.openingTransaction, jupiter.market, { preferredRpc: supplied.rpc })), supplied]
    : "compactedSlot" in market ? undefined : await findJupiterTransactions(pair, market.settledSlot, preferReserveHistory);
  if (!transactions) throw new ReviewError(503, "Open a receipt with the original Jupiter Forecast transactions for this closed market.");
  const [openTx, detectedClose] = transactions;
  return verifyJupiterReceipt(pair, market, openTx, supplied ?? detectedClose);
}

function verifyJupiterReceipt(pair: JupiterPair, market: JupiterSnapshot, openTx: SolanaTransaction, closeTx: SolanaTransaction) {
  const { jupiter, opensAt, closesAt } = pair;
  const open = oraclePrice(openTx, jupiter.market, opensAt, openInstruction);
  const close = oraclePrice(closeTx, jupiter.market, closesAt, closeInstruction);
  const outcome = marketOutcome(open, close);
  const upBps = outcome === "UP" ? 10_000 : 0;
  const mismatch = "The recorded Jupiter Forecast settlement does not match these observations.";
  requireProof(market.opensAt === opensAt && market.closesAt === closesAt && openTx.slot < closeTx.slot, mismatch);
  if ("compactedSlot" in market) verifyClosedJupiterPayout(closeTx, pair, market.compactedSlot, market.compactedAt, upBps);
  else requireProof(market.open === open && market.close === close && market.settledSlot === closeTx.slot && market.upBps === upBps, mismatch);
  return {
    outcome, open, close,
    records: [
      { label: "Opening price transaction", url: `https://explorer.solana.com/tx/${openTx.transaction.signatures[0]}` },
      { label: "Closing price and outcome transaction", url: `https://explorer.solana.com/tx/${closeTx.transaction.signatures[0]}` },
      { label: "Finalized market account", url: `https://explorer.solana.com/address/${jupiter.market}` },
    ],
  };
}

type PolygonLog = {
  address: string; topics: string[]; data: string; removed?: boolean; transactionHash: string;
};
type PolygonReceipt = { transactionHash: string; status: string; blockNumber: string; blockHash: string; logs: PolygonLog[] };
type PolygonBlock = { number: string; hash: string; transactions: string[] };
type PolygonFinality = { url: string; height: bigint };
type PolymarketPair = Pick<ForecastPair, "opensAt" | "closesAt" | "polymarket">;

async function polygonRequest<T>(url: string, method: string, params: unknown[], signal = AbortSignal.timeout(8_000)) {
  const response = await fetch(url, {
    method: "POST", cache: "no-store", signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) {
    const retryAfter = serviceRetryAfter(response.status, response.headers);
    if (retryAfter !== undefined) throw new ReviewError(503, "Polygon RPC refused the request.", retryAfter);
    throw new Error("Polygon RPC refused the request.");
  }
  const { result } = await response.json() as { result?: T };
  if (result == null) throw new Error("Polygon RPC did not return finalized evidence.");
  return result;
}

function polygonRpc<T>(method: string, params: unknown[], isPending?: (result: T) => boolean) {
  return fromRpc(polygonRpcs, url => polygonRequest<T>(url, method, params), "Polygon", isPending);
}

function observePolygonRead<T>(read: Promise<T>) {
  return read.catch((error: unknown) => {
    if (error instanceof ReviewError) {
      if (error.status !== 503) throw error;
      return error;
    }
    return new ReviewError(503, "The Polygon evidence could not be read.");
  });
}

function strongestPolygonFailure(first: ReviewError, ...reads: unknown[]) {
  return reads.reduce<ReviewError>((strongest, read) =>
    read instanceof ReviewError && (read.retryAfter ?? -1) > (strongest.retryAfter ?? -1) ? read : strongest, first);
}

function readablePolygonReceiptLog(log: PolygonLog) {
  return typeof log?.address === "string" && /^0x[0-9a-f]{40}$/i.test(log.address) &&
    Array.isArray(log.topics) && log.topics.every(topic => hasAbiWords(topic, 1)) &&
    typeof log.data === "string" && log.data.length % 2 === 0 && /^0x[0-9a-f]*$/i.test(log.data) &&
    hasAbiWords(log.transactionHash, 1) && (log.removed === undefined || typeof log.removed === "boolean");
}

type PolygonRead<T> = { value: T } |
  { error: Pick<ReviewError, "status" | "message" | "retryAfter"> };

// The comparison page and receipt API can load separate ReviewError classes.
const globalPolygonReads = globalThis as typeof globalThis & {
  aftlineInFlightPolygonProofReads?: {
    receipts: Map<string, Promise<PolygonRead<PolygonReceipt>>>;
    blocks: Map<string, Promise<PolygonRead<PolygonBlock>>>;
    reporter: Map<string, Promise<PolygonRead<string>>>;
  };
};
const inFlightPolygonReads = globalPolygonReads.aftlineInFlightPolygonProofReads ??= {
  receipts: new Map(),
  blocks: new Map(),
  reporter: new Map(),
};

async function sharePolygonRead<T>(reads: Map<string, Promise<PolygonRead<T>>>, key: string, read: () => Promise<T>) {
  let pending = reads.get(key);
  if (!pending) {
    pending = read().then(value => ({ value }), (error: unknown) => {
      if (!(error instanceof ReviewError)) throw error;
      const { status, message, retryAfter } = error;
      return { error: { status, message, retryAfter } };
    }).finally(() => { reads.delete(key); });
    reads.set(key, pending);
  }

  const result = await pending;
  if ("value" in result) return result.value;
  const { status, message, retryAfter } = result.error;
  throw new ReviewError(status, message, retryAfter);
}

function polygonReceipt(id: string) {
  return sharePolygonRead(inFlightPolygonReads.receipts, id, () => fromRpc(polygonRpcs, async url => {
    const receipt = await polygonRequest<PolygonReceipt>(url, "eth_getTransactionReceipt", [id]);
    const hasHash = hasAbiWords(receipt.transactionHash, 1);
    requireProof((!hasHash || receipt.transactionHash === id) && receipt.status !== "0x0",
      "The Polygon transaction did not succeed.");
    if (!hasHash || receipt.status !== "0x1" || !hasAbiWords(receipt.blockHash, 1) ||
        typeof receipt.blockNumber !== "string" || !/^0x[0-9a-f]+$/i.test(receipt.blockNumber) ||
        !Array.isArray(receipt.logs) || !receipt.logs.every(readablePolygonReceiptLog)) {
      throw new ReviewError(503, "The Polygon transaction receipt is temporarily unavailable.");
    }
    return receipt;
  }, "Polygon"));
}

function polygonEvents(receipt: PolygonReceipt, contract: string, event: string) {
  return receipt.logs.filter(log => log.address.toLowerCase() === contract && log.topics[0] === event && !log.removed);
}

function requirePolygonEventReceipt(log: PolygonLog, receipt: PolygonReceipt) {
  requireProof(log.transactionHash.toLowerCase() === receipt.transactionHash.toLowerCase(),
    "The Polygon event does not match the transaction receipt.");
}

function polygonEvent(receipt: PolygonReceipt, contract: string, event: string, condition: string) {
  const logs = polygonEvents(receipt, contract, event);
  const matches = logs.filter(log => log.topics[1] === condition);
  requireProof(matches.length > 0, logs.length ? "This transaction belongs to a different Polymarket condition." :
    "The transaction does not contain the expected Polymarket event.");
  requireProof(matches.length === 1, "The Polymarket event could not be identified unambiguously.");
  requirePolygonEventReceipt(matches[0], receipt);
  return matches[0];
}

function hasAbiWords(data: unknown, length: number): data is string {
  return typeof data === "string" && data.length === 2 + 64 * length && /^0x[0-9a-f]*$/i.test(data);
}

function words(data: string, length: number) {
  requireProof(hasAbiWords(data, length), "The Polygon record has an unexpected ABI layout.");
  return Array.from({ length }, (_, index) => BigInt(`0x${data.slice(2 + 64 * index, 66 + 64 * index)}`));
}

function hexBlock(value: bigint) {
  return `0x${(value > 0n ? value : 0n).toString(16)}`;
}

function polygonBlockAt(url: string, height: bigint | "finalized") {
  const params = [height === "finalized" ? height : hexBlock(height), false];
  const key = JSON.stringify([url, ...params]);
  return sharePolygonRead(inFlightPolygonReads.blocks, key,
    () => polygonRequest<PolygonBlock>(url, "eth_getBlockByNumber", params));
}

function matchesPolygonBlock(receipt: PolygonReceipt, height: bigint, block: PolygonBlock) {
  return block.number === hexBlock(height) && typeof block.hash === "string" &&
    block.hash.toLowerCase() === receipt.blockHash.toLowerCase() &&
    Array.isArray(block.transactions) && block.transactions.includes(receipt.transactionHash);
}

async function finalizedPolygonHeadAt(url: string): Promise<PolygonFinality> {
  const block = await polygonBlockAt(url, "finalized");
  return { url, height: BigInt(block.number) };
}

async function readPolygonWithRetryHint<T>(providers: string[], read: (url: string) => Promise<T>,
  isPending: (evidence: T) => boolean) {
  let retryAfter: number | undefined;
  const evidence = await fromRpc(providers, async url => {
    try {
      return await read(url);
    } catch (error) {
      if (error instanceof ReviewError && error.status === 503 && error.retryAfter !== undefined) {
        retryAfter = Math.max(retryAfter ?? 0, error.retryAfter);
      }
      throw error;
    }
  }, "Polygon", isPending);
  // fromRpc returns pending evidence when another provider fails, so keep its retry hint alongside it.
  return { evidence, retryAfter };
}

async function requirePolygonFinality<T>(providers: string[], read: (url: string) => Promise<T>,
  isPending: (evidence: T) => boolean, pendingMessage: string) {
  const { evidence, retryAfter } = await readPolygonWithRetryHint(providers, read, isPending);
  if (isPending(evidence)) throw new ReviewError(503, pendingMessage, retryAfter);
  return evidence;
}

function finalizedPolygonHead(minimumBlock = 0n) {
  return requirePolygonFinality(polygonRpcs, finalizedPolygonHeadAt, block => block.height < minimumBlock,
    "The Polymarket payout has not reached finalized commitment.");
}

async function verifyPolygonReceiptBlocks(receipt: PolygonReceipt, head: PolygonFinality, other = receipt) {
  const receiptHeight = BigInt(receipt.blockNumber);
  const otherHeight = BigInt(other.blockNumber);
  const providers = [head.url, ...polygonRpcs.filter(url => url !== head.url)];
  await requirePolygonFinality(providers, async url => {
    const finalized = url === head.url ? head : await finalizedPolygonHeadAt(url);
    if (finalized.height < receiptHeight || finalized.height < otherHeight) return false;
    const receiptLookup = observePolygonRead(polygonBlockAt(url, receiptHeight));
    const [receiptBlock, otherBlock] = await Promise.all([
      receiptLookup, otherHeight === receiptHeight ? receiptLookup : observePolygonRead(polygonBlockAt(url, otherHeight)),
    ]);
    if (receiptBlock instanceof ReviewError) throw strongestPolygonFailure(receiptBlock, otherBlock);
    if (otherBlock instanceof ReviewError) throw otherBlock;
    return matchesPolygonBlock(receipt, receiptHeight, receiptBlock) && matchesPolygonBlock(other, otherHeight, otherBlock);
  }, canonical => !canonical, "The Polygon RPCs have not confirmed the canonical transaction blocks.");
}

async function findPolygonEvent(contract: string, event: string, condition: string, from: bigint, to: bigint,
  read = polygonRpc) {
  function unavailable(records: unknown) {
    if (!Array.isArray(records) || !records.length) return true;
    const [log] = records;
    const conflict = "The matching Polygon event is ambiguous.";
    requireProof(records.length === 1 && !log?.removed, conflict);
    if (typeof log?.address !== "string" || !/^0x[0-9a-f]{40}$/i.test(log.address) ||
        !Array.isArray(log.topics) || !hasAbiWords(log.topics[0], 1) || !hasAbiWords(log.topics[1], 1)) return true;
    requireProof(log.address.toLowerCase() === contract && log.topics[0] === event && log.topics[1] === condition, conflict);
    return !hasAbiWords(log.transactionHash, 1);
  }

  async function ask(fromBlock: bigint, toBlock: bigint) {
    const logs = await read<unknown>("eth_getLogs", [{
      address: contract, topics: [event, condition], fromBlock: hexBlock(fromBlock), toBlock: hexBlock(toBlock),
    }], unavailable);
    return Array.isArray(logs) ? logs : [];
  }

  let logs: unknown[];
  try {
    logs = await ask(from, to);
  } catch (error) {
    // A free public endpoint refuses a range of more than 100 blocks. When no endpoint answered the whole range, ask
    // for it in slices of 64 and read the slices as one range.
    if (!(error instanceof ReviewError) || error.status !== 503 || error.retryAfter !== undefined || to - from < 64n) throw error;
    logs = [];
    for (let start = from; start <= to; start += 64n) {
      logs.push(...await ask(start, start + 63n < to ? start + 63n : to));
    }
  }
  if (unavailable(logs)) throw new ReviewError(503, "The matching finalized Polygon transaction is still being indexed.");
  const [log] = logs as PolygonLog[];
  return log.transactionHash;
}

type PolygonPayoutIndex = { block?: bigint; retryAfter?: number };

async function readPolygonPayoutIndex(condition: string): Promise<PolygonPayoutIndex> {
  const result = await fetch(`https://data-api.polymarket.com/v2/resolutions?condition=${condition}`, {
    cache: "no-store", signal: AbortSignal.timeout(4_000),
  }).catch(() => null);
  if (!result?.ok) return { retryAfter: serviceRetryAfter(result?.status, result?.headers) };
  const { data } = (await result.json().catch(() => null)) ?? {};
  if (!Array.isArray(data)) return {};
  const entry = data.find(item => item?.condition_id === condition && item.status === "resolved");
  return entry && Number.isSafeInteger(entry.resolved_block) && entry.resolved_block > 0
    ? { block: BigInt(entry.resolved_block) } : {};
}

function polygonResultQuery(condition: string, block: string) {
  return [{ to: polygonBinary, data: `0x8b005065${condition.slice(2)}` }, block];
}

function isPolygonResultState(state: unknown): state is string {
  return typeof state === "string" && state.length === 66 && /^0x0{63}[01]$/.test(state);
}

async function findHistoricalPolygonPayout(condition: string, head: bigint, { firstState, bracketState, logs }: {
  firstState: typeof polygonRpc; bracketState: typeof polygonRpc; logs: typeof polygonRpc;
}) {
  async function hasResult(height: bigint, read = bracketState) {
    const state = await read<unknown>("eth_call", polygonResultQuery(condition, hexBlock(height)), value => !isPolygonResultState(value));
    if (!isPolygonResultState(state)) throw new ReviewError(503, "The historical Polymarket state is unavailable.");
    return BigInt(state) === 1n;
  }

  // BinaryModule keeps the result once written. Verify both sides of that transition at numbered blocks.
  if (head <= 0n || !(await hasResult(head, firstState))) {
    throw new ReviewError(503, "The Polymarket payout has not reached this finalized block.");
  }
  let high = head;
  let low: bigint;
  let step = 256n;
  for (;;) {
    const previous = high > step ? high - step : 0n;
    if (!(await hasResult(previous))) {
      low = previous;
      break;
    }
    if (previous === 0n) throw new ReviewError(503, "The historical Polymarket result could not be bounded.");
    high = previous;
    step *= 4n;
  }
  while (high - low > 64n) {
    const middle = (low + high) / 2n;
    if (await hasResult(middle)) high = middle;
    else low = middle;
  }
  return findPolygonEvent(polygonBinary, payoutTopic, condition, low + 1n, high, logs);
}

async function findPolygonPayout(condition: string, head: bigint, index: PolygonPayoutIndex) {
  // The index hint, range scans and archive reads share a budget across providers.
  const signal = AbortSignal.timeout(5_000);
  const { block: indexed } = index;
  let requests = 0;
  let retryAfter = index.retryAfter;
  let bracketReserveStarted = false;
  let preferHistoricalReserve = false;
  function reader(activeSignal: AbortSignal, prestart?: "ordered" | "positive-state" | "bracket-state"): typeof polygonRpc {
    return async <T>(method: string, params: unknown[], isPending?: (result: T) => boolean) => {
      type ProviderResult = { url: string; value: NonNullable<T> };
      const block = params[1];
      const historicalState = method === "eth_call" && typeof block === "string" && /^0x[0-9a-f]+$/.test(block);
      const useHistoricalReserve = historicalState && preferHistoricalReserve;
      const providers = historicalState
        ? useHistoricalReserve ? [polygonHistoricalStateReserve, polygonRpcs[0]] : polygonHistoricalStateRpcs
        : polygonRpcs;
      const [primaryUrl, reserveUrl] = providers;
      async function request(url: string, readSignal = activeSignal): Promise<ProviderResult> {
        if (readSignal.aborted || requests >= 24) {
          throw new ReviewError(503, "The Polymarket payout search is temporarily unavailable.");
        }
        requests++;
        return { url, value: await polygonRequest<T>(url, method, params, readSignal) };
      }
      const failover = async (read: (url: string) => Promise<ProviderResult>) => {
        // Unhedged: the search prestarts its own reserve after 1 s inside a 5 s budget and keeps the primary's decision order.
        const { url, value } = await fromRpc(providers, async url => {
          try {
            return await read(url);
          } catch (error) {
            if (error instanceof ReviewError && error.status === 503 && error.retryAfter !== undefined) {
              retryAfter = Math.max(retryAfter ?? 0, error.retryAfter);
            }
            throw error;
          }
        }, "Polygon", isPending && (result => isPending(result.value)), { hedge: false });
        if (historicalState && isPolygonResultState(value)) preferHistoricalReserve = url === polygonHistoricalStateReserve;
        return value;
      };
      const bracketProbe = prestart === "bracket-state";
      if (!prestart || useHistoricalReserve || activeSignal.aborted || (bracketProbe && bracketReserveStarted)) return failover(request);

      const cancel = new AbortController();
      const requestSignal = AbortSignal.any([activeSignal, cancel.signal]);
      const earlyState = prestart === "ordered" ? undefined : Promise.withResolvers<ProviderResult>();
      const deadline = Promise.withResolvers<never>();
      const onDeadline = () => deadline.reject(activeSignal.reason);
      activeSignal.addEventListener("abort", onDeadline, { once: true });
      let reserve: Promise<ProviderResult> | undefined;
      let reserveReady = false;
      const timer = setTimeout(() => {
        if (activeSignal.aborted || requests >= 24) return;
        if (bracketProbe) bracketReserveStarted = true;
        reserve = request(reserveUrl, requestSignal).then(result => {
          // Numbered state guides the range search; the payout still needs its finalized proof.
          if (earlyState && !activeSignal.aborted && isPolygonResultState(result.value) && (bracketProbe || BigInt(result.value) === 1n)) {
            earlyState.resolve(result);
          }
          return result;
        }).finally(() => { reserveReady = !activeSignal.aborted; });
        void reserve.catch(() => undefined);
      }, 1_000);

      try {
        return await failover(async url => {
          if (url === primaryUrl) {
            const primary = request(url, earlyState ? requestSignal : activeSignal);
            return Promise.race(earlyState ? [primary, deadline.promise, earlyState.promise] : [primary, deadline.promise]);
          }
          clearTimeout(timer);
          // Keep the primary's decision order, even when the reserve has already replied.
          if (reserve && reserveReady) return reserve;
          activeSignal.throwIfAborted();
          return Promise.race([reserve ?? request(url), deadline.promise]);
        });
      } finally {
        clearTimeout(timer);
        activeSignal.removeEventListener("abort", onDeadline);
        cancel.abort();
      }
    };
  }

  if (indexed !== undefined && indexed <= head) {
    const readHint = reader(AbortSignal.any([signal, AbortSignal.timeout(1_000)]));
    try {
      return await findPolygonEvent(polygonBinary, payoutTopic, condition, indexed, indexed, readHint);
    } catch (error) {
      if (!(error instanceof ReviewError) || error.status !== 503) throw error;
    }
  }

  const read = reader(signal);
  let tip = head;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (attempt === 1) {
        const refreshed = await read<{ number: string }>("eth_getBlockByNumber", ["finalized", false],
          block => BigInt(block.number) <= tip);
        const nextTip = BigInt(refreshed.number);
        if (nextTip <= tip) break;
        tip = nextTip;
      }
      const scan = attempt === 0 ? reader(signal, "ordered") : read;
      return await findPolygonEvent(polygonBinary, payoutTopic, condition, tip - 256n, tip, scan);
    } catch (error) {
      if (!(error instanceof ReviewError) || error.status !== 503) throw error;
    }
  }
  try {
    return await findHistoricalPolygonPayout(condition, tip, {
      firstState: reader(signal, "positive-state"), bracketState: reader(signal, "bracket-state"), logs: reader(signal, "ordered"),
    });
  } catch (error) {
    if (error instanceof ReviewError && error.status === 503 && retryAfter !== undefined &&
        (error.retryAfter === undefined || error.retryAfter < retryAfter)) {
      throw new ReviewError(503, "The Polymarket payout search is temporarily unavailable.", retryAfter);
    }
    throw error;
  }
}

async function polygonPayout(condition: string, head: PolygonFinality) {
  const providers = [head.url, ...polygonRpcs.filter(url => url !== head.url)];
  const { evidence: final, retryAfter } = await readPolygonWithRetryHint(providers, async url => {
    const state = await polygonRequest<unknown>(url, "eth_call", polygonResultQuery(condition, "finalized"));
    if (!isPolygonResultState(state)) throw new ReviewError(503, "The finalized Polymarket state is unavailable.");
    return state;
  }, state => BigInt(state) === 0n);
  if (BigInt(final) === 0n) {
    if (retryAfter !== undefined) throw new ReviewError(503, "The Polymarket payout has not reached finalized commitment.", retryAfter);
    return null;
  }
  const index = await readPolygonPayoutIndex(condition);
  return polygonReceipt(await findPolygonPayout(condition, head.height, index));
}

function polygonReporterCall(data: string, length: number) {
  return sharePolygonRead(inFlightPolygonReads.reporter, `${length}:${data}`, () => requirePolygonFinality(polygonRpcs,
    url => polygonRequest<string>(url, "eth_call", [{ to: polygonReporter, data }, "finalized"]),
    value => !hasAbiWords(value, length), "The Polygon reporter evidence is temporarily unavailable."));
}

export async function verifyPolymarketWindow(pair: PolymarketPair) {
  const window = await polygonReporterCall(`0x310e8bae${pair.polymarket.condition.slice(2)}`, 4);
  const [asset, duration, start, end] = words(window, 4);
  requireProof(asset === BigInt(`0x${polygonAsset}`) && duration === BigInt(pair.closesAt - pair.opensAt) &&
    start === BigInt(pair.opensAt) && end === BigInt(pair.closesAt),
  "The Polygon reporter is not bound to this BTC window and calculation.");
}

async function suppliedPolygonReceipt(transaction: string) {
  requireProof(/^0x[0-9a-f]{64}$/i.test(transaction), "Enter a valid Polygon transaction hash.");
  return polygonReceipt(transaction.toLowerCase());
}

export async function replayPolymarket(pair: PolymarketPair, transaction?: string, reportTransaction?: string) {
  const payoutRead = transaction === undefined ? undefined : suppliedPolygonReceipt(transaction);
  const reportRead = hasAbiWords(transaction, 1) && hasAbiWords(reportTransaction, 1)
    ? polygonReceipt(reportTransaction.toLowerCase()) : undefined;
  // Observe early rejection without taking priority over payout validation.
  void reportRead?.catch(() => undefined);
  return replayPolymarketReceipt(pair, { reportTransaction, supplied: await payoutRead, reportRead });
}

type PolygonWindow = Pick<PolymarketPair, "opensAt" | "closesAt">;

function polygonQuestion({ opensAt, closesAt }: PolygonWindow) {
  // ChainlinkReporterModule.computeQuestionId uses abi.encode(bytes32, bytes32, uint256, uint256).
  const input = Buffer.alloc(128);
  input.write("CHAINLINK_CANDLE");
  input.write(polygonAsset, 32, "hex");
  input.writeBigUInt64BE(BigInt(closesAt - opensAt), 88);
  input.writeBigUInt64BE(BigInt(opensAt), 120);
  return `0x${Buffer.from(keccak_256(input)).toString("hex")}`;
}

function readPolymarketPriceReport(source: PolygonLog) {
  const [open, close, reportedPayout] = words(source.data, 3);
  const outcome = marketOutcome(open, close);
  const up = outcome === "UP" ? 1_000_000n : 0n;
  requireProof(open > 0n && close > 0n && open < (1n << 191n) && close < (1n << 191n) && reportedPayout === up,
    "The finalized Polymarket payout does not match the reporter observations.");
  return { open, close, outcome, up };
}

export function replayPinnedPolymarket(window: PolygonWindow, transaction: string, reportTransaction: string) {
  return replayPinnedPolymarketEvidence(window, transaction, reportTransaction, false);
}

export function replayPinnedPolymarketForCompare(window: PolygonWindow, transaction: string, reportTransaction: string) {
  return replayPinnedPolymarketEvidence(window, transaction, reportTransaction, true);
}

async function replayPinnedPolymarketEvidence(window: PolygonWindow, transaction: string, reportTransaction: string,
  allowUnavailablePayout: boolean) {
  const [payout, report] = await Promise.all([
    observePolygonRead(suppliedPolygonReceipt(transaction)),
    observePolygonRead(suppliedPolygonReceipt(reportTransaction)),
  ]);
  if (report instanceof ReviewError) throw strongestPolygonFailure(report, payout);
  if (payout instanceof ReviewError && !allowUnavailablePayout) throw payout;
  const question = polygonQuestion(window);
  // Both transactions can batch unrelated markets. Bind the report to this exact Chainlink question first.
  const reports = polygonEvents(report, polygonReporter, reportTopic).filter(log => log.topics[2] === question);
  requireProof(reports.length > 0, "The Polygon price report is for a different question.");
  requireProof(reports.length === 1, "The Polymarket event could not be identified unambiguously.");
  const source = reports[0];
  const condition = source.topics[1];
  requireProof(/^0x01[0-9a-f]{32}0{30}$/.test(condition),
    "The transaction does not contain a valid Polymarket condition.");
  requirePolygonEventReceipt(source, report);
  const polymarket = { condition, slug: `btc-updown-15m-${window.opensAt}` };
  if (payout instanceof ReviewError) {
    readPolymarketPriceReport(source);
    const [timing, finality] = await Promise.all([
      observePolygonRead(verifyPolymarketWindow({ ...window, polymarket })),
      observePolygonRead(finalizedPolygonHead().then(head => verifyPolygonReceiptBlocks(report, head))),
    ]);
    if (timing instanceof ReviewError) throw strongestPolygonFailure(timing, finality, payout);
    if (finality instanceof ReviewError) throw strongestPolygonFailure(finality, payout);
    return { polymarket, evidence: null, retryAfter: payout.retryAfter };
  }
  polygonEvent(payout, polygonBinary, payoutTopic, condition);
  const evidence = await replayPolymarketReceipt({ ...window, polymarket }, { supplied: payout, pinned: { report, question } });
  return { polymarket, evidence };
}

async function replayPolymarketReceipt(pair: PolymarketPair, { reportTransaction, supplied, pinned, reportRead }: {
  reportTransaction?: string; supplied?: PolygonReceipt; pinned?: { report: PolygonReceipt; question: string };
  reportRead?: Promise<PolygonReceipt>;
}) {
  const { polymarket } = pair;
  const { condition } = polymarket;
  if (supplied) polygonEvent(supplied, polygonBinary, payoutTopic, condition);
  let head = await finalizedPolygonHead(supplied && BigInt(supplied.blockNumber));
  const payout = supplied ?? await polygonPayout(condition, head);
  if (!payout) return null;
  const payoutLog = polygonEvent(payout, polygonBinary, payoutTopic, condition);
  const payoutBlock = BigInt(payout.blockNumber);
  if (payoutBlock > head.height) head = await finalizedPolygonHead(payoutBlock);
  if (reportTransaction !== undefined) {
    requireProof(/^0x[0-9a-f]{64}$/i.test(reportTransaction), "Enter a valid Polygon report transaction hash.");
  }
  // Unhedged, as for the payout search: an ambiguity is a 422 from whichever endpoint answers, so the first endpoint asked decides.
  const orderedPolygonRpc = <T>(method: string, params: unknown[], isPending?: (result: T) => boolean) =>
    fromRpc(polygonRpcs, url => polygonRequest<T>(url, method, params), "Polygon", isPending, { hedge: false });
  const [reportId] = await Promise.all([
    pinned?.report.transactionHash ?? reportTransaction?.toLowerCase() ??
      findPolygonEvent(polygonReporter, reportTopic, condition, payoutBlock - 128n, payoutBlock, orderedPolygonRpc),
    verifyPolymarketWindow(pair),
  ]);
  const report = pinned?.report ?? await (reportRead ?? polygonReceipt(reportId));
  const source = polygonEvent(report, polygonReporter, reportTopic, condition);
  const question = pinned?.question ?? polygonQuestion(pair);
  requireProof(source.topics[2] === question, "The Polygon price report is for a different question.");
  const { open, close, outcome, up } = readPolymarketPriceReport(source);
  const reportBlock = BigInt(report.blockNumber);
  const [offset, count, actualUp, actualDown] = words(payoutLog.data, 4);
  requireProof(reportBlock >= payoutBlock - 128n && reportBlock <= payoutBlock &&
    offset === 32n && count === 2n && actualUp === up && actualDown === 1_000_000n - up,
  "The finalized Polymarket payout does not match the reporter observations.");
  await verifyPolygonReceiptBlocks(payout, head, report);
  return {
    outcome, open, close,
    records: [
      { label: "Price report transaction", url: polygonTransactionExplorer + reportId },
      { label: "Payout transaction", url: polygonTransactionExplorer + payout.transactionHash },
    ],
  };
}
