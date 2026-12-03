import { createHash } from "node:crypto";
import {
  isBlockhash, isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_SLOT_SKIPPED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SLOT_SKIPPED,
} from "@solana/kit";
import { candleStart, candleUrl, fetchCandle, priceUnits, type CoinbasePair, type PriceEvidence } from "./coinbase";
import { devnetReader, explorerUrl, getDevnetRpc } from "./devnet";
import { ReviewError } from "./review-error";

export type Outcome = "YES" | "NO";

export type SlotRule = {
  source: "Solana devnet";
  targetSlot: string;
  endsAt: number;
} & (
  | { kind: "block-produced" }
  | { kind: "transaction-count"; minimumTransactions: number }
);

export type ClosingBlockRule = {
  source: "Solana devnet";
  kind: "closing-transactions";
  anchorSlot: string;
  endsAt: number;
  minimumTransactions: number;
};

export type PriceRule = {
  source: "Coinbase Exchange";
  kind: "coinbase-price";
  pair: CoinbasePair;
  endsAt: number;
  threshold: string;
};

export type Rule = SlotRule | ClosingBlockRule | PriceRule;

export type BlockEvidence = {
  witnessSlot: string;
  parentSlot: string;
  blockhash: string;
  transactionCount: number | null;
};

export type ClosingBlockEvidence = BlockEvidence & {
  previousTime: number;
  parentTime: number;
  blockTime: number;
};

export type Evidence = BlockEvidence | ClosingBlockEvidence | PriceEvidence;

export const BLOCK_MEMO_PREFIX = "settlement-check:2:";
export const SOURCE_MEMO_PREFIX = "settlement-check:3:";
const slotText = /^[1-9]\d{0,14}$/;
const genesisOrSlot = /^(0|[1-9]\d{0,14})$/;
const maxTxCount = 99_999;

export function parseRule(name: string, endsAt: number): Rule | null {
  if (!Number.isSafeInteger(endsAt) || endsAt <= 0 || endsAt > 4_102_444_800) return null;
  const closing = /^SD3 FROM ([1-9]\d{0,14}) TX >= ([1-9]\d{0,4})$/.exec(name);
  if (closing?.[0] === name) {
    return {
      source: "Solana devnet", kind: "closing-transactions", endsAt, anchorSlot: closing[1],
      minimumTransactions: Number(closing[2]),
    };
  }
  const price = /^SD3 CB ((?:BTC|ETH|SOL)-USD) > ([\d.]{1,16})$/.exec(name);
  if (price?.[0] === name && priceUnits(price[2])) {
    return { source: "Coinbase Exchange", kind: "coinbase-price", endsAt, pair: price[1] as CoinbasePair, threshold: price[2] };
  }
  const match = /^SD2 SLOT ([1-9]\d{0,14})( PRODUCED| TX >= ([1-9]\d{0,4}))$/.exec(name);
  if (!match || match[0] !== name) return null;
  const common = { source: "Solana devnet" as const, targetSlot: match[1], endsAt };
  return match[3] === undefined
    ? { ...common, kind: "block-produced" }
    : { ...common, kind: "transaction-count", minimumTransactions: Number(match[3]) };
}

export function makeRuleName(targetSlot: bigint, type: string, threshold: string | undefined, endsAt: number) {
  const suffix = type === "produced" ? "PRODUCED" : type === "transactions" ? `TX >= ${threshold}` : null;
  if (!suffix) throw new ReviewError(422, "Choose produced or transactions.");
  const name = `SD2 SLOT ${targetSlot.toString()} ${suffix}`;
  if (!parseRule(name, endsAt)) throw new ReviewError(422, "The slot or transaction threshold is outside the supported range.");
  return name;
}

export function readBlockEvidence(values: unknown, rule: SlotRule): BlockEvidence {
  if (!Array.isArray(values) || values.length !== 4) {
    throw new ReviewError(422, "Expected one finalized block witness.");
  }
  const [witnessSlot, parentSlot, blockhash, transactionCount] = values;
  if (typeof witnessSlot !== "string" || witnessSlot.trim() !== witnessSlot || !slotText.test(witnessSlot) ||
      typeof parentSlot !== "string" || parentSlot.trim() !== parentSlot || !genesisOrSlot.test(parentSlot) ||
      typeof blockhash !== "string" || !isBlockhash(blockhash) ||
      BigInt(witnessSlot) < BigInt(rule.targetSlot) || BigInt(parentSlot) >= BigInt(rule.targetSlot)) {
    throw new ReviewError(422, "The finalized block cannot prove what happened at the target slot.");
  }
  const needsCount = witnessSlot === rule.targetSlot && rule.kind === "transaction-count";
  const validCount = typeof transactionCount === "number" && Number.isInteger(transactionCount) &&
    transactionCount >= 0 && transactionCount <= maxTxCount;
  if (needsCount ? !validCount : transactionCount !== null) {
    throw new ReviewError(422, "The finalized block witness does not contain the expected transaction count.");
  }
  return { witnessSlot, parentSlot, blockhash, transactionCount };
}

async function fetchSlotEvidence(rule: SlotRule): Promise<BlockEvidence> {
  const rpc = await getDevnetRpc();
  const read = devnetReader();
  const target = BigInt(rule.targetSlot);
  const [witness] = await read(rpc.getBlocksWithLimit(target, 1, { commitment: "finalized" }));
  if (witness === undefined) {
    throw new ReviewError(409, "Waiting for a finalized block at or after the target slot.");
  }
  const config = { commitment: "finalized", rewards: false, maxSupportedTransactionVersion: 1 } as const;
  const needCount = rule.kind === "transaction-count" && witness === target;
  if (needCount) {
    const block = await read(rpc.getBlock(witness, { ...config, transactionDetails: "signatures" }));
    if (!block) throw new ReviewError(503, "The finalized block is temporarily unavailable.");
    return readBlockEvidence([
      witness.toString(), block.parentSlot.toString(), block.blockhash, block.signatures.length,
    ], rule);
  }
  const block = await read(rpc.getBlock(witness, { ...config, transactionDetails: "none" }));
  if (!block) throw new ReviewError(503, "The finalized block is temporarily unavailable.");
  return readBlockEvidence([witness.toString(), block.parentSlot.toString(), block.blockhash, null], rule);
}

function readClosingEvidence(values: unknown, rule: ClosingBlockRule): ClosingBlockEvidence {
  if (!Array.isArray(values) || values.length !== 7) throw new ReviewError(422, "Expected a closing block witness.");
  const [witnessSlot, parentSlot, blockhash, transactionCount, previousTime, parentTime, blockTime] = values;
  if (typeof witnessSlot !== "string" || !slotText.test(witnessSlot) ||
      typeof parentSlot !== "string" || !slotText.test(parentSlot) ||
      BigInt(witnessSlot) <= BigInt(parentSlot) || BigInt(parentSlot) < BigInt(rule.anchorSlot) ||
      typeof blockhash !== "string" || !isBlockhash(blockhash) ||
      !Number.isInteger(transactionCount) || transactionCount < 0 || transactionCount > maxTxCount ||
      !Number.isSafeInteger(previousTime) || !Number.isSafeInteger(parentTime) || !Number.isSafeInteger(blockTime) ||
      previousTime >= rule.endsAt || parentTime < rule.endsAt || blockTime < parentTime) {
    throw new ReviewError(422, "The block witness does not prove the observation followed trading close.");
  }
  return { witnessSlot, parentSlot, blockhash, transactionCount, previousTime, parentTime, blockTime };
}

type ClosingSlots = { parent: bigint; witness: bigint; previous?: bigint };

async function fetchClosingEvidence(rule: ClosingBlockRule, known?: ClosingSlots) {
  const rpc = await getDevnetRpc();
  const read = devnetReader();
  const commitment = "finalized" as const;
  const config = { commitment, rewards: false, maxSupportedTransactionVersion: 1 } as const;
  const firstSlot = async (slot: bigint) => (await read(rpc.getBlocksWithLimit(slot, 1, { commitment })))[0];
  const blockTime = async (slot: bigint) => {
    const time = await read(rpc.getBlockTime(slot));
    if (time == null) throw new ReviewError(503, "A finalized Solana block timestamp is unavailable.");
    return Number(time);
  };
  const atOrAfter = async (slot: bigint) => {
    try { return { slot, time: await blockTime(slot) }; } catch (error) {
      if (!isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SLOT_SKIPPED) &&
          !isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_SLOT_SKIPPED)) throw error;
      const next = await firstSlot(slot);
      if (next === undefined) throw new ReviewError(503, "The finalized block history is temporarily unavailable.");
      return { slot: next, time: await blockTime(next) };
    }
  };
  let parent = known?.parent;
  let witness = known?.witness;
  if (!known) {
    let low = BigInt(rule.anchorSlot);
    const finalized = await read(rpc.getSlot({ commitment }));
    const tipTime = await blockTime(finalized);
    let high = finalized;
    if (low >= high || tipTime < rule.endsAt) {
      throw new ReviewError(409, "Waiting for finalized Solana blocks after trading closes.");
    }
    // Test a recent lower bound first and retain the creation slot if it was already past cutoff.
    const recent = finalized - BigInt((tipTime - rule.endsAt + 3) * 6);
    if (recent > low) {
      const { slot, time } = await atOrAfter(recent);
      if (time < rule.endsAt) low = slot + 1n;
      else high = recent;
    }
    while (low < high) {
      const middle = (low + high) / 2n;
      const { slot, time } = await atOrAfter(middle);
      if (time < rule.endsAt) low = slot + 1n;
      else high = middle;
    }
    parent = await firstSlot(low);
    witness = parent === undefined ? undefined : await firstSlot(parent + 1n);
  }
  if (parent === undefined || witness === undefined) {
    throw new ReviewError(409, "Waiting for a finalized child block after trading closes.");
  }
  const previous = known?.previous;
  // The finalized ancestry is fixed. Re-read both timestamps and the witness after locating it.
  const [block, boundary] = await Promise.all([
    read(rpc.getBlock(witness, { ...config, transactionDetails: "signatures" })),
    previous !== undefined
      ? blockTime(parent).then(time => ({ time, previous }))
      : read(rpc.getBlock(parent, { ...config, transactionDetails: "none" })).then(result =>
        result?.blockTime == null ? null : { time: Number(result.blockTime), previous: result.parentSlot }),
  ]);
  if (!boundary || block?.blockTime == null || block.parentSlot !== parent) {
    throw new ReviewError(503, "The finalized closing block is temporarily unavailable.");
  }
  const evidence = readClosingEvidence([
    witness.toString(), parent.toString(), block.blockhash, block.signatures.length,
    await blockTime(boundary.previous), boundary.time, Number(block.blockTime),
  ], rule);
  return { evidence, slots: { parent, witness, previous: boundary.previous } };
}

const closingChecks = new Map<string, { slots?: ClosingSlots; pending?: Promise<ClosingBlockEvidence> }>();

export function fetchEvidence(rule: Rule, approved?: Evidence): Promise<Evidence> {
  if (rule.kind === "coinbase-price") return fetchCandle(rule.pair, candleStart(rule.endsAt));
  if (rule.kind !== "closing-transactions") return fetchSlotEvidence(rule);

  const key = `${rule.anchorSlot}:${rule.endsAt}`;
  const entry = closingChecks.get(key) ?? {};
  if (approved && "parentTime" in approved) {
    const parent = BigInt(approved.parentSlot);
    const witness = BigInt(approved.witnessSlot);
    const previous = entry.slots?.parent === parent && entry.slots.witness === witness ? entry.slots.previous : undefined;
    return fetchClosingEvidence(rule, { parent, witness, previous }).then(result => result.evidence);
  }
  if (entry.pending) return entry.pending;
  if (closingChecks.size >= 24 && !closingChecks.has(key)) closingChecks.delete(closingChecks.keys().next().value!);
  closingChecks.set(key, entry);
  // Share concurrent reads. Reuse located slots for the next fresh read.
  entry.pending = fetchClosingEvidence(rule, entry.slots).then(({ evidence, slots }) => {
    entry.slots = slots;
    return evidence;
  }).finally(() => { entry.pending = undefined; });
  return entry.pending;
}

export function calculateOutcome(rule: Rule, evidence: Evidence): Outcome {
  if ("close" in evidence) {
    if (rule.kind !== "coinbase-price") throw new ReviewError(422, "The evidence source does not match the rule.");
    return priceUnits(evidence.close)! > priceUnits(rule.threshold)! ? "YES" : "NO";
  }
  if (rule.kind === "coinbase-price") throw new ReviewError(422, "The evidence source does not match the rule.");
  if (rule.kind === "closing-transactions") {
    return evidence.transactionCount !== null && evidence.transactionCount >= rule.minimumTransactions ? "YES" : "NO";
  }
  if (evidence.witnessSlot !== rule.targetSlot) return "NO";
  if (rule.kind === "block-produced") return "YES";
  return evidence.transactionCount !== null && evidence.transactionCount >= rule.minimumTransactions ? "YES" : "NO";
}

export function observationLabel(rule: Rule, evidence: Evidence) {
  if ("close" in evidence) return `$${evidence.close} closing price`;
  if (rule.kind === "closing-transactions") return `${evidence.transactionCount} transactions`;
  if (rule.kind === "coinbase-price") throw new ReviewError(422, "The evidence source does not match the rule.");
  if (evidence.witnessSlot !== rule.targetSlot) return "Slot skipped";
  if (rule.kind === "transaction-count") return `${evidence.transactionCount} transactions`;
  return "Block produced";
}

export function ruleLabel(rule: Rule) {
  if (rule.kind === "coinbase-price") {
    return `${rule.pair} closes above $${rule.threshold} in the first full Coinbase minute after trading closes`;
  }
  if (rule.kind === "closing-transactions") {
    return `The finalized block after the first block at trading close contains at least ${rule.minimumTransactions} transactions`;
  }
  return rule.kind === "block-produced" ? `Slot ${rule.targetSlot} is produced`
    : `Slot ${rule.targetSlot} contains at least ${rule.minimumTransactions} transactions`;
}

export function evidenceMemo(evidence: Evidence) {
  if ("close" in evidence) return `${SOURCE_MEMO_PREFIX}${JSON.stringify([evidence.candleStart, evidence.close])}`;
  const { witnessSlot, parentSlot, blockhash, transactionCount } = evidence;
  if ("parentTime" in evidence) {
    return `${SOURCE_MEMO_PREFIX}${JSON.stringify([
      witnessSlot, parentSlot, blockhash, transactionCount, evidence.previousTime, evidence.parentTime, evidence.blockTime,
    ])}`;
  }
  return `${BLOCK_MEMO_PREFIX}${JSON.stringify([witnessSlot, parentSlot, blockhash, transactionCount])}`;
}

export function readEvidenceMemo(memo: string, rule: Rule) {
  try {
    const prefix = "targetSlot" in rule ? BLOCK_MEMO_PREFIX : SOURCE_MEMO_PREFIX;
    if (!memo.startsWith(prefix) || memo.length > 220) throw new Error();
    const values: unknown = JSON.parse(memo.slice(prefix.length));
    let evidence: Evidence;
    if (rule.kind === "coinbase-price") {
      if (!Array.isArray(values) || values.length !== 2 || values[0] !== candleStart(rule.endsAt) ||
          typeof values[1] !== "string" || !priceUnits(values[1])) throw new Error();
      evidence = { candleStart: values[0], close: values[1] };
    } else {
      evidence = rule.kind === "closing-transactions" ? readClosingEvidence(values, rule) : readBlockEvidence(values, rule);
    }
    if (memo !== evidenceMemo(evidence)) throw new Error();
    return evidence;
  } catch {
    throw new ReviewError(422, "The transaction is missing valid evidence for the committed rule.");
  }
}

export function evidenceDigest(evidence: Evidence) {
  return createHash("sha256").update(evidenceMemo(evidence)).digest("hex");
}

export function sourceUrl(rule: Rule, evidence: Evidence) {
  if ("close" in evidence && rule.kind === "coinbase-price") return candleUrl(rule.pair, evidence.candleStart);
  if ("close" in evidence) throw new ReviewError(422, "The evidence source does not match the rule.");
  return explorerUrl("block", evidence.witnessSlot);
}
