import { randomBytes } from "node:crypto";
import {
  address, appendTransactionMessageInstructions, assertIsFullySignedTransaction, blockhash,
  compileTransaction, createNoopSigner, createTransactionMessage, getAddressEncoder,
  getCompiledTransactionMessageDecoder, getProgramDerivedAddress, getPublicKeyFromAddress,
  getSignatureFromTransaction, isAddress, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, verifySignature,
  type Address, type Instruction,
} from "@solana/kit";
import { COLLATERAL_MINT, getDevnetRpc, rpcRequest } from "./devnet";
import { parseRule, ruleLabel } from "./evidence";
import { getDepositLiquidityInstructionAsync } from "./predict-generated/instructions/depositLiquidity";
import { getInitializeMarketInstructionAsync } from "./predict-generated/instructions/initializeMarket";
import { findMarketPda, findNoMintPda, findVaultPda, findYesMintPda } from "./predict-generated/pdas";
import { ReviewError } from "./review-error";
import { readWireTransaction, sameBytes, wireTransaction } from "./transaction";

const metadataProgram = address("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const tokenProgram = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const associatedTokenProgram = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const computeBudgetProgram = address("ComputeBudget111111111111111111111111111111");
const addressEncoder = getAddressEncoder();

export type MarketCreationPlan = {
  authority: Address;
  marketId: string;
  name: string;
  endTime: number;
  liquidity: number;
};

function parsePlan(input: unknown): MarketCreationPlan {
  if (!input || typeof input !== "object") throw new ReviewError(400, "Provide a market creation plan.");
  const { authority, marketId, name, endTime, liquidity } = input as Record<string, unknown>;
  if (typeof authority !== "string" || !isAddress(authority) ||
      typeof marketId !== "string" || !/^\d{1,20}$/.test(marketId) || BigInt(marketId) >= (1n << 64n) ||
      typeof name !== "string" || typeof endTime !== "number" || !parseRule(name, endTime) ||
      typeof liquidity !== "number" || !Number.isInteger(liquidity) || liquidity < 0 || liquidity > 1_000_000) {
    throw new ReviewError(422, "The market creation plan is invalid.");
  }
  return { authority, marketId, name, endTime, liquidity };
}

async function metadataAddress(mint: Address) {
  const [pda] = await getProgramDerivedAddress({
    programAddress: metadataProgram,
    seeds: ["metadata", addressEncoder.encode(metadataProgram), addressEncoder.encode(mint)],
  });
  return pda;
}

export async function buildMarketCreationTransaction(
  plan: MarketCreationPlan,
  lifetime: Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0],
) {
  const authority = createNoopSigner(plan.authority);
  const marketId = BigInt(plan.marketId);
  const [market] = await findMarketPda({ marketId });
  const [[yesMint], [noMint]] = await Promise.all([findYesMintPda({ market }), findNoMintPda({ market })]);
  const [yesMetadata, noMetadata] = await Promise.all([metadataAddress(yesMint), metadataAddress(noMint)]);
  const instructions: Instruction[] = [await getInitializeMarketInstructionAsync({
    authority, market, collateralMint: COLLATERAL_MINT, yesMint, noMint, yesMetadata, noMetadata,
    marketId, name: plan.name, endTs: plan.endTime, initialPriceBps: 5_000,
  })];
  if (plan.liquidity > 0) {
    // PREDICT's initial reserve calculation exceeds the default compute budget.
    const computeLimit = new Uint8Array(5);
    computeLimit[0] = 2; // SetComputeUnitLimit
    new DataView(computeLimit.buffer).setUint32(1, 700_000, true);
    instructions.unshift({ programAddress: computeBudgetProgram, data: computeLimit });
    const [[vault], [userCollateral]] = await Promise.all([findVaultPda({ market }), getProgramDerivedAddress({
      programAddress: associatedTokenProgram,
      seeds: [addressEncoder.encode(plan.authority), addressEncoder.encode(tokenProgram), addressEncoder.encode(COLLATERAL_MINT)],
    })]);
    instructions.push(await getDepositLiquidityInstructionAsync({
      signer: authority, market, collateralMint: COLLATERAL_MINT, vault, userCollateral,
      amount: BigInt(plan.liquidity) * 1_000_000n,
    }));
  }
  const message = createTransactionMessage({ version: "legacy" });
  const withPayer = setTransactionMessageFeePayer(plan.authority, message);
  const withLifetime = setTransactionMessageLifetimeUsingBlockhash(lifetime, withPayer);
  return { market, transaction: compileTransaction(appendTransactionMessageInstructions(instructions, withLifetime)) };
}

export async function prepareMarketCreation(input: Record<string, unknown>) {
  const { authority, kind, minutes, threshold, liquidity, pair } = input;
  if (typeof authority !== "string" || !isAddress(authority)) throw new ReviewError(400, "Connect a devnet wallet.");
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 6 || minutes > 1_440) {
    throw new ReviewError(422, "Choose a duration between 6 and 1440 minutes.");
  }
  if ((kind !== "closing-transactions" && kind !== "coinbase-price") || typeof threshold !== "string") {
    throw new ReviewError(422, "Select a supported rule and enter its threshold.");
  }
  const rpc = await getDevnetRpc();
  const [currentSlot, { value: lifetime }] = await Promise.all([
    rpc.getSlot({ commitment: "finalized" }).send(rpcRequest()),
    rpc.getLatestBlockhash({ commitment: "confirmed" }).send(rpcRequest()),
  ]);
  const endTime = Math.ceil(Date.now() / 1_000) + minutes * 60;
  const normalizedPrice = threshold.includes(".") ? threshold.replace(/0+$/, "").replace(/\.$/, "") : threshold;
  const name = kind === "closing-transactions" ? `SD3 FROM ${currentSlot} TX >= ${threshold}`
    : `SD3 CB ${typeof pair === "string" ? pair : ""} > ${normalizedPrice}`;
  const rule = parseRule(name, endTime);
  if (!rule) throw new ReviewError(422, "Choose a supported market pair and a threshold in the allowed range.");
  // The PREDICT trading interface reads market IDs as JavaScript numbers.
  const marketId = randomBytes(6).readUIntLE(0, 6).toString();
  const plan = parsePlan({ authority, marketId, name, endTime, liquidity });
  const { market, transaction } = await buildMarketCreationTransaction(plan, lifetime);
  const wire = wireTransaction(transaction);
  const { value: simulation } = await rpc.simulateTransaction(wire, {
    encoding: "base64", commitment: "confirmed", sigVerify: false,
  }).send(rpcRequest());
  if (simulation.err) {
    throw new ReviewError(422, "Market creation did not pass simulation. Check devnet SOL and your mUSDC balance.");
  }
  return {
    plan, market, description: ruleLabel(rule), transaction: wire,
    lastValidBlockHeight: lifetime.lastValidBlockHeight.toString(),
  };
}

export type PreparedMarketCreation = Awaited<ReturnType<typeof prepareMarketCreation>>;

export async function submitMarketCreation(input: unknown, wire: string) {
  const plan = parsePlan(input);
  const transaction = readWireTransaction(wire);
  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  const { market, transaction: expected } = await buildMarketCreationTransaction(plan, {
    blockhash: blockhash(compiled.lifetimeToken), lastValidBlockHeight: 0n,
  });
  if (!sameBytes(transaction.messageBytes, expected.messageBytes)) {
    throw new ReviewError(422, "The signed transaction differs from the market creation plan.");
  }
  const payerSignature = transaction.signatures[plan.authority];
  if (!payerSignature || !await verifySignature(await getPublicKeyFromAddress(plan.authority), payerSignature, transaction.messageBytes)) {
    throw new ReviewError(422, "A valid signature from the market authority is required.");
  }
  assertIsFullySignedTransaction(transaction);
  const id = getSignatureFromTransaction(transaction);
  const rpc = await getDevnetRpc();
  const getStatus = async () => (await rpc.getSignatureStatuses([id], { searchTransactionHistory: true }).send(rpcRequest())).value[0];
  const status = await getStatus();
  if (status?.err) throw new ReviewError(409, "Market creation failed on devnet.");
  if (status) return { market, signature: id };
  const currentSlot = await rpc.getSlot({ commitment: "finalized" }).send(rpcRequest());
  const rule = parseRule(plan.name, plan.endTime)!;
  if (("targetSlot" in rule && BigInt(rule.targetSlot) <= currentSlot) ||
      ("anchorSlot" in rule && BigInt(rule.anchorSlot) > currentSlot) ||
      plan.endTime <= Date.now() / 1_000 + 300) {
    throw new ReviewError(409, "The rule or market deadline is too close. Prepare a new transaction.");
  }
  try {
    const sentSignature = await rpc.sendTransaction(wireTransaction(transaction), {
      encoding: "base64", preflightCommitment: "confirmed", skipPreflight: false, maxRetries: 2n,
    }).send(rpcRequest());
    if (sentSignature !== id) throw new Error("Devnet returned an unexpected transaction signature.");
  } catch {
    const checked = await getStatus().catch(() => null);
    if (checked?.err) throw new ReviewError(409, "Market creation failed on devnet.");
    if (!checked) throw new ReviewError(503, "Submission could not be confirmed. Check the original signature before retrying.");
  }
  return { market, signature: id };
}
