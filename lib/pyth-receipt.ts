import { createHash } from "node:crypto";
import {
  address, getAddressEncoder, getBase58Encoder, signature, walkInstructions,
  type Address, type CompiledTransactionMessage, type LoadedAddresses, type MetaWithInnerInstructions,
  type Signature, type Slot, type TracedInstruction, type TransactionError, type UnixTimestamp,
} from "@solana/kit";
import { explorerUrl, getDevnetRpc, PREDICT_PROGRAM, rpcRequest } from "./devnet";
import { readMarket } from "./markets";
import { getResolveBetVaultInstructionDataEncoder } from "./predict-generated/instructions/resolveBetVault";
import { Side } from "./predict-generated/types/side";
import { evaluatePythObservation } from "./pyth-rule";
import { ReviewError } from "./review-error";

export const pythExampleSignature = signature("2BNTeX9zC2nB8HqcLbGMq71J3HfS8aKGZxiAxNuPk8F6BbkUFgfuMGQTK6hgQpsenV2w7xhFK8Ty2d4tByt7W7Zf");
export const PYTH_RESOLVER_PROGRAM = address("9wzmgmenVRKRamYLC2Ug3DHdKxd7MKNd76nofkRpAjza");
const receiver = address("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const solUsdFeed = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const addressEncoder = getAddressEncoder();
const base58 = getBase58Encoder();

function requireProof<T>(value: T, message: string): asserts value {
  if (!value) throw new ReviewError(422, message);
}

async function historicalTransaction(id: Signature) {
  const rpc = await getDevnetRpc();
  const result = await rpc.getTransaction(id, {
    commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0,
  }).send(rpcRequest());
  const returnedSignature = result?.transaction?.signatures?.[0];
  requireProof(result?.meta?.err == null && (returnedSignature == null || returnedSignature === id),
    "A transaction in this example is not an eligible finalized record.");
  if (result?.meta?.err !== null || result.blockTime == null || returnedSignature == null ||
      !Array.isArray(result.transaction?.message?.instructions)) {
    throw new ReviewError(503, "This historical devnet transaction is unavailable from the current RPC.");
  }
  return { ...result, meta: result.meta, blockTime: Number(result.blockTime) };
}

function requiredInstruction(
  instructions: Awaited<ReturnType<typeof historicalTransaction>>["transaction"]["message"]["instructions"],
  program: string,
) {
  const matches = instructions.filter(instruction => instruction.programId === program && "data" in instruction);
  requireProof(matches.length === 1 && "data" in matches[0], "A required historical instruction could not be located.");
  return {
    accounts: matches[0].accounts,
    data: Buffer.from(base58.encode(matches[0].data)),
  };
}

type PythMessage = Exclude<CompiledTransactionMessage, { version: 1 }>;
type SettlementInstructions = MetaWithInnerInstructions & { loadedAddresses?: LoadedAddresses | null };
type SettlementResponse = {
  slot: Slot;
  blockTime: UnixTimestamp | null;
  meta: (SettlementInstructions & { err: TransactionError | null }) | null;
};

function requiredTracedInstruction(instructions: readonly TracedInstruction[], program: string) {
  const matches = instructions.filter(instruction => instruction.programAddress === program && instruction.data);
  const [match] = matches;
  requireProof(matches.length === 1 && match.accounts && match.data, "A required historical instruction could not be located.");
  return { trace: match.trace, accounts: match.accounts.map(account => account.address), data: Buffer.from(match.data) };
}

export function inspectPythResolution(compiledMessage: PythMessage, meta: SettlementInstructions) {
  const loadedAddresses = meta.loadedAddresses;
  const lookups = compiledMessage.version === 0 ? compiledMessage.addressTableLookups ?? [] : [];
  requireProof((loadedAddresses?.writable?.length ?? 0) === lookups.reduce((count, lookup) => count + lookup.writableIndexes.length, 0) &&
    (loadedAddresses?.readonly?.length ?? 0) === lookups.reduce((count, lookup) => count + lookup.readonlyIndexes.length, 0),
  "The finalized Pyth transaction is missing its address lookup table accounts.");

  let instructions;
  try {
    instructions = walkInstructions({ compiledMessage, meta, loadedAddresses });
  } catch {
    throw new ReviewError(422, "The finalized Pyth transaction contains invalid instruction accounts.");
  }
  const resolution = requiredTracedInstruction(instructions.filter(instruction => instruction.trace.kind === "outer"), PYTH_RESOLVER_PROGRAM);
  const trace = resolution.trace;
  requireProof(trace.kind === "outer" && resolution.data.length === 2 && resolution.data[0] === 1 &&
    resolution.accounts.length === 6 && resolution.accounts[5] === PREDICT_PROGRAM,
  "The transaction is not a supported Pyth resolution.");
  const [configuration, vault, marketAddress, priceAccount, resolverAuthority] = resolution.accounts;
  const cpi = requiredTracedInstruction(instructions.filter(instruction =>
    instruction.trace.kind === "inner" && instruction.trace.outerIndex === trace.index), PREDICT_PROGRAM);
  requireProof(cpi.accounts.join() === [resolverAuthority, vault, marketAddress].join(),
    "The Pyth resolver did not settle the expected PREDICT market.");
  return { configuration, vault, marketAddress, priceAccount, side: resolution.data[1], cpiData: cpi.data };
}

function usd(value: bigint, decimals: number) {
  const digits = value.toString().padStart(decimals + 1, "0");
  return `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`.replace(/0+$/, "").replace(/\.$/, "");
}

async function latestSuccessfulUse(account: Address, before: Signature) {
  const rpc = await getDevnetRpc();
  const prior = await rpc.getSignaturesForAddress(account, {
    before, limit: 6, commitment: "finalized",
  }).send(rpcRequest());
  const previous = prior.find(record => record.err === null);
  if (!previous) throw new ReviewError(503, "The resolution refers to a rule or observation that the RPC could not find.");
  return previous.signature;
}

export async function readPythReceipt(id: Signature, settle: SettlementResponse, compiledMessage: PythMessage) {
  requireProof(settle.meta?.err === null && settle.blockTime != null,
    "A transaction in this example is not an eligible finalized record.");
  const { configuration, vault, marketAddress, priceAccount, side: resolvedSide, cpiData } = inspectPythResolution(compiledMessage, settle.meta);
  const rpc = await getDevnetRpc();

  const [configSignature, priceSignature, accountResult, market] = await Promise.all([
    latestSuccessfulUse(configuration, id),
    latestSuccessfulUse(priceAccount, id),
    rpc.getMultipleAccounts([configuration, priceAccount], {
      commitment: "finalized", encoding: "base64", minContextSlot: settle.slot,
    }).send(rpcRequest()),
    readMarket(marketAddress, settle.slot),
  ]);
  const [configState, priceState] = accountResult.value;
  if (!(accountResult.context?.slot >= settle.slot) || !configState || !priceState) {
    throw new ReviewError(503, "The finalized resolver and Pyth account snapshot is temporarily unavailable.");
  }
  requireProof(configState.owner === PYTH_RESOLVER_PROGRAM && priceState.owner === receiver,
    "The resolver or Pyth account has an unexpected owner.");
  const [record, publish] = await Promise.all([historicalTransaction(configSignature), historicalTransaction(priceSignature)]);
  requireProof(record.slot < publish.slot && publish.slot < settle.slot, "The historical transactions are out of sequence.");

  const configAccount = Buffer.from(configState.data[0], "base64");
  const priceUpdate = Buffer.from(priceState.data[0], "base64");

  const config = requiredInstruction(record.transaction.message.instructions, PYTH_RESOLVER_PROGRAM);
  const postUpdate = requiredInstruction(publish.transaction.message.instructions, receiver);

  requireProof(config.data.length === 69 && config.data[0] === 0 && config.accounts[1] === configuration &&
    configAccount.length === 108 && configAccount.subarray(0, 8).toString() === "CALLEDB1" &&
    configAccount.subarray(8, 40).equals(config.data.subarray(1, 33)) &&
    configAccount.subarray(40, 72).equals(Buffer.from(addressEncoder.encode(config.accounts[0]))) &&
    configAccount.subarray(72).equals(config.data.subarray(33)),
    "The resolver account does not match the recorded rule.");

  const updateDiscriminator = createHash("sha256").update("global:post_update").digest().subarray(0, 8);
  const priceDiscriminator = createHash("sha256").update("account:PriceUpdateV2").digest().subarray(0, 8);
  requireProof(postUpdate.accounts[4] === priceAccount && postUpdate.data.length >= 97 &&
    postUpdate.data.subarray(0, 8).equals(updateDiscriminator) && postUpdate.data.readUInt32LE(8) === 85 &&
    priceUpdate.length >= 133 && priceUpdate.subarray(0, 8).equals(priceDiscriminator) && priceUpdate[40] === 1,
    "The historical instruction is missing a fully verified Pyth price update.");

  const message = postUpdate.data.subarray(12, 97);
  const feed = message.subarray(1, 33).toString("hex");
  const rawPrice = message.readBigInt64BE(33);
  const confidence = message.readBigUInt64BE(41);
  const exponent = message.readInt32BE(49);
  const publishedAt = message.readBigInt64BE(53);
  requireProof(message[0] === 0 && priceUpdate.subarray(41, 73).toString("hex") === feed &&
    priceUpdate.readBigInt64LE(73) === rawPrice && priceUpdate.readBigUInt64LE(81) === confidence &&
    priceUpdate.readInt32LE(89) === exponent && priceUpdate.readBigInt64LE(93) === publishedAt &&
    priceUpdate.readBigUInt64LE(125) === publish.slot,
    "The Pyth account does not match the price message written in the historical transaction.");

  const threshold = config.data.readBigInt64LE(33);
  const thresholdExponent = config.data.readInt32LE(41);
  const cutoff = config.data.readBigInt64LE(45);
  requireProof(publishedAt <= BigInt(settle.blockTime) && BigInt(record.blockTime) < cutoff && BigInt(market.endTime) === cutoff,
    "The Pyth update, committed cutoff, and settlement do not align with the recorded market timeline.");
  const priceRule = {
    feed: solUsdFeed,
    threshold: threshold.toString(),
    exponent: thresholdExponent,
    cutoff: Number(cutoff),
    maxDelaySeconds: config.data.readBigUInt64LE(53).toString(),
    maxConfidenceBps: config.data.readBigUInt64LE(61).toString(),
  };
  const oracleObservation = {
    feed,
    price: rawPrice.toString(),
    confidence: confidence.toString(),
    exponent,
    publishedAt: Number(publishedAt),
  };
  const result = evaluatePythObservation(priceRule, oracleObservation);
  if ("reason" in result) throw new ReviewError(422, result.reason);
  const { outcome } = result;
  const side = outcome === "YES" ? Side.Yes : Side.No;
  const expectedCpi = getResolveBetVaultInstructionDataEncoder().encode({ winningSide: side });
  requireProof(resolvedSide === side && cpiData.equals(Buffer.from(expectedCpi)) &&
    market.authority === vault && market.phase === "resolved" && market.winningSide === outcome,
    "The rule result does not match the PREDICT settlement instruction and market state.");

  return {
    kind: "pyth" as const,
    market: { address: market.address, name: market.name, winningSide: market.winningSide },
    outcome,
    source: "Pyth SOL/USD",
    strikeUsd: usd(threshold, -exponent),
    closeUsd: usd(rawPrice, -exponent),
    confidenceUsd: usd(confidence, -exponent),
    feed: solUsdFeed,
    cutoff: Number(cutoff),
    publishedAt: Number(publishedAt),
    postedAt: publish.blockTime,
    settledAt: Number(settle.blockTime),
    priceRule,
    oracleObservation,
    transactions: [
      { label: "Rule recorded", signature: configSignature, slot: record.slot.toString(), url: explorerUrl("tx", configSignature) },
      { label: "Pyth update posted", signature: priceSignature, slot: publish.slot.toString(), url: explorerUrl("tx", priceSignature) },
      { label: "PREDICT recorded the outcome", signature: id, slot: settle.slot.toString(), url: explorerUrl("tx", id) },
    ],
  };
}
