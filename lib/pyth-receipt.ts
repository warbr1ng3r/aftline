import { createHash } from "node:crypto";
import { address, getAddressEncoder, getBase58Encoder, signature, type Address, type Signature } from "@solana/kit";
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

async function transaction(id: Signature) {
  const rpc = await getDevnetRpc();
  const result = await rpc.getTransaction(id, {
    commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0,
  }).send(rpcRequest());
  if (!result) throw new ReviewError(503, "This historical devnet transaction is unavailable from the current RPC.");
  requireProof(result.meta && !result.meta.err && result.transaction.signatures[0] === id &&
    result.blockTime != null, "A transaction in this example is not an eligible finalized record.");
  return { ...result, meta: result.meta, blockTime: Number(result.blockTime) };
}

function requiredInstruction(
  instructions: Awaited<ReturnType<typeof transaction>>["transaction"]["message"]["instructions"],
  program: string,
) {
  const matches = instructions.filter(instruction => instruction.programId === program && "data" in instruction);
  requireProof(matches.length === 1 && "data" in matches[0], "A required historical instruction could not be located.");
  return {
    index: instructions.indexOf(matches[0]),
    accounts: matches[0].accounts,
    data: Buffer.from(base58.encode(matches[0].data)),
  };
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
  requireProof(previous, "The resolution refers to a rule or observation that the RPC could not find.");
  return previous.signature;
}

export async function readPythReceipt(id: Signature) {
  const rpc = await getDevnetRpc();
  const settle = await transaction(id);
  const resolution = requiredInstruction(settle.transaction.message.instructions, PYTH_RESOLVER_PROGRAM);
  requireProof(resolution.data.length === 2 && resolution.data[0] === 1 &&
    resolution.accounts.length === 6 && resolution.accounts[5] === PREDICT_PROGRAM,
    "The transaction is not a supported Pyth resolution.");
  const [configuration, vault, marketAddress, priceAccount, resolverAuthority] = resolution.accounts;
  const invocations = settle.meta.innerInstructions?.find(group => group.index === resolution.index);
  const cpi = requiredInstruction(invocations?.instructions ?? [], PREDICT_PROGRAM);
  requireProof(cpi.accounts.join() === [resolverAuthority, vault, marketAddress].join(),
    "The Pyth resolver did not settle the expected PREDICT market.");

  const [configSignature, priceSignature, accountResult, market] = await Promise.all([
    latestSuccessfulUse(configuration, id),
    latestSuccessfulUse(priceAccount, id),
    rpc.getMultipleAccounts([configuration, priceAccount], {
      commitment: "finalized", encoding: "base64", minContextSlot: settle.slot,
    }).send(rpcRequest()),
    readMarket(marketAddress, settle.slot),
  ]);
  const [record, publish] = await Promise.all([transaction(configSignature), transaction(priceSignature)]);
  requireProof(record.slot < publish.slot && publish.slot < settle.slot, "The historical transactions are out of sequence.");

  const [configState, priceState] = accountResult.value;
  requireProof(configState?.owner === PYTH_RESOLVER_PROGRAM && priceState?.owner === receiver,
    "The resolver or Pyth account has an unexpected owner.");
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
  requireProof(resolution.data[1] === side && cpi.data.equals(Buffer.from(expectedCpi)) &&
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
    settledAt: settle.blockTime,
    priceRule,
    oracleObservation,
    transactions: [
      { label: "Rule recorded", signature: configSignature, slot: record.slot.toString(), url: explorerUrl("tx", configSignature) },
      { label: "Pyth update posted", signature: priceSignature, slot: publish.slot.toString(), url: explorerUrl("tx", priceSignature) },
      { label: "PREDICT recorded the outcome", signature: id, slot: settle.slot.toString(), url: explorerUrl("tx", id) },
    ],
  };
}
